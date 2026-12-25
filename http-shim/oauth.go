package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	oauthScopeDefault    = "lms:read"
	oauthPendingTTL      = 15 * time.Minute
	oauthCodeTTL         = 5 * time.Minute
	oauthAccessTTL       = 30 * 24 * time.Hour
	oauthRefreshTTL      = 90 * 24 * time.Hour
	oauthStateFilename   = "oauth-state.json"
	oauthKeyFilename     = "oauth.key"
	defaultGoogleAuthURL = "https://accounts.google.com/o/oauth2/v2/auth"
	defaultGoogleTokURL  = "https://oauth2.googleapis.com/token"
	defaultGoogleUserURL = "https://openidconnect.googleapis.com/v1/userinfo"
)

type googleConfig struct {
	ClientID       string
	ClientSecret   string
	AllowedEmails  map[string]bool
	AllowedDomains map[string]bool
	AuthURL        string
	TokenURL       string
	UserInfoURL    string
}

func (g googleConfig) enabled() bool {
	return g.ClientID != "" && g.ClientSecret != ""
}

func (g googleConfig) isAllowed(email string) bool {
	email = strings.ToLower(strings.TrimSpace(email))
	if email == "" {
		return false
	}
	if len(g.AllowedEmails) == 0 && len(g.AllowedDomains) == 0 {
		return true
	}
	if g.AllowedEmails[email] {
		return true
	}
	if at := strings.LastIndex(email, "@"); at >= 0 {
		domain := email[at+1:]
		if g.AllowedDomains[domain] {
			return true
		}
	}
	return false
}

func parseAllowlist(csv string) map[string]bool {
	out := map[string]bool{}
	for _, part := range strings.Split(csv, ",") {
		v := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(part), "@")))
		if v != "" {
			out[v] = true
		}
	}
	return out
}

type pendingGoogleState struct {
	AuthReqID string
	ExpiresAt time.Time
}

type oauthClient struct {
	ClientID     string   `json:"client_id"`
	ClientName   string   `json:"client_name,omitempty"`
	RedirectURIs []string `json:"redirect_uris"`
	CreatedAt    int64    `json:"created_at"`
}

type oauthUser struct {
	UserID       string `json:"user_id"`
	AuthKind     string `json:"auth_kind,omitempty"` // "moodle" (default) or "google"
	MoodleUserID int    `json:"moodle_user_id,omitempty"`
	Email        string `json:"email,omitempty"`
	FullName     string `json:"fullname"`
	Username     string `json:"username,omitempty"`
	EncToken     string `json:"enc_token,omitempty"`
	UpdatedAt    int64  `json:"updated_at"`
}

type oauthTokenRecord struct {
	Hash      string `json:"hash"`
	Kind      string `json:"kind"` // "access" or "refresh"
	UserID    string `json:"user_id"`
	ClientID  string `json:"client_id"`
	Scope     string `json:"scope"`
	ExpiresAt int64  `json:"expires_at"`
}

type persistedOAuthState struct {
	Clients map[string]oauthClient      `json:"clients"`
	Users   map[string]oauthUser        `json:"users"`
	Tokens  map[string]oauthTokenRecord `json:"tokens"`
}

type pendingAuthReq struct {
	ID                  string
	ClientID            string
	RedirectURI         string
	State               string
	CodeChallenge       string
	CodeChallengeMethod string
	Scope               string
	Passport            string
	ExpiresAt           time.Time
}

type authCodeRecord struct {
	Code                string
	ClientID            string
	RedirectURI         string
	CodeChallenge       string
	CodeChallengeMethod string
	Scope               string
	UserID              string
	ExpiresAt           time.Time
}

type oauthServer struct {
	mu        sync.Mutex
	publicURL string
	stateDir  string
	key       []byte
	moodle       *moodleClient
	google       googleConfig
	quickLogin   bool
	quickPIN     string
	httpCli      *http.Client
	now          func() time.Time

	clients      map[string]oauthClient
	users        map[string]oauthUser
	tokens       map[string]oauthTokenRecord
	pending      map[string]pendingAuthReq
	googleStates map[string]pendingGoogleState
	codes        map[string]authCodeRecord
}

func newOAuthServer(publicURL, stateDir, envKey string, moodle *moodleClient, google googleConfig) (*oauthServer, error) {
	if stateDir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, fmt.Errorf("cannot resolve home dir: %w", err)
		}
		stateDir = filepath.Join(home, ".config", "lms-mcp-shim")
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("create oauth state dir: %w", err)
	}
	key, err := loadOrCreateKey(stateDir, envKey)
	if err != nil {
		return nil, err
	}
	if google.AuthURL == "" {
		google.AuthURL = defaultGoogleAuthURL
	}
	if google.TokenURL == "" {
		google.TokenURL = defaultGoogleTokURL
	}
	if google.UserInfoURL == "" {
		google.UserInfoURL = defaultGoogleUserURL
	}
	o := &oauthServer{
		publicURL:    strings.TrimRight(publicURL, "/"),
		stateDir:     stateDir,
		key:          key,
		moodle:       moodle,
		google:       google,
		httpCli:      &http.Client{Timeout: 15 * time.Second},
		now:          time.Now,
		clients:      map[string]oauthClient{},
		users:        map[string]oauthUser{},
		tokens:       map[string]oauthTokenRecord{},
		pending:      map[string]pendingAuthReq{},
		googleStates: map[string]pendingGoogleState{},
		codes:        map[string]authCodeRecord{},
	}
	if err := o.loadLocked(); err != nil {
		return nil, err
	}
	return o, nil
}

func loadOrCreateKey(stateDir, envKey string) ([]byte, error) {
	if raw := strings.TrimSpace(envKey); raw != "" {
		if b, err := hex.DecodeString(raw); err == nil && len(b) == 32 {
			return b, nil
		}
		if b, err := base64.StdEncoding.DecodeString(raw); err == nil && len(b) == 32 {
			return b, nil
		}
		return nil, errors.New("LMS_OAUTH_KEY harus 32 byte (hex 64 karakter atau base64)")
	}
	keyPath := filepath.Join(stateDir, oauthKeyFilename)
	if data, err := os.ReadFile(keyPath); err == nil {
		b, err := hex.DecodeString(strings.TrimSpace(string(data)))
		if err != nil || len(b) != 32 {
			return nil, fmt.Errorf("invalid key file %s", keyPath)
		}
		return b, nil
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := os.WriteFile(keyPath, []byte(hex.EncodeToString(key)+"\n"), 0o600); err != nil {
		return nil, err
	}
	return key, nil
}

func (o *oauthServer) statePath() string {
	return filepath.Join(o.stateDir, oauthStateFilename)
}

func (o *oauthServer) loadLocked() error {
	data, err := os.ReadFile(o.statePath())
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var st persistedOAuthState
	if err := json.Unmarshal(data, &st); err != nil {
		return fmt.Errorf("corrupt oauth state: %w", err)
	}
	if st.Clients != nil {
		o.clients = st.Clients
	}
	if st.Users != nil {
		o.users = st.Users
	}
	if st.Tokens != nil {
		o.tokens = st.Tokens
	}
	return nil
}

func (o *oauthServer) saveLocked() error {
	st := persistedOAuthState{
		Clients: o.clients,
		Users:   o.users,
		Tokens:  o.tokens,
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := o.statePath() + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, o.statePath())
}

func (o *oauthServer) encrypt(plaintext string) (string, error) {
	block, err := aes.NewCipher(o.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, []byte(plaintext), nil)
	return base64.StdEncoding.EncodeToString(sealed), nil
}

func (o *oauthServer) decrypt(encoded string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(o.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	ns := gcm.NonceSize()
	if len(raw) < ns {
		return "", errors.New("ciphertext too short")
	}
	plain, err := gcm.Open(nil, raw[:ns], raw[ns:], nil)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

func randomHex(nBytes int) (string, error) {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func hashToken(tok string) string {
	sum := sha256.Sum256([]byte(tok))
	return hex.EncodeToString(sum[:])
}

func verifyPKCES256(verifier, challenge string) bool {
	if verifier == "" || challenge == "" {
		return false
	}
	sum := sha256.Sum256([]byte(verifier))
	got := base64.RawURLEncoding.EncodeToString(sum[:])
	return subtle.ConstantTimeCompare([]byte(got), []byte(challenge)) == 1
}

func isAllowedRedirectURI(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "https":
		return u.Host != ""
	case "http":
		host := strings.ToLower(u.Hostname())
		return host == "localhost" || host == "127.0.0.1" || host == "::1"
	case "javascript", "data", "vbscript", "file":
		return false
	default:
		// Native app custom schemes (e.g. cursor://, claude://, vscode://).
		return true
	}
}

func (o *oauthServer) baseURL(r *http.Request) string {
	if o.publicURL != "" {
		return o.publicURL
	}
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	host := r.Host
	if fwd := r.Header.Get("X-Forwarded-Host"); fwd != "" {
		host = strings.TrimSpace(strings.Split(fwd, ",")[0])
	}
	return scheme + "://" + host
}

func writeOAuthJSON(w http.ResponseWriter, code int, v any) {
	b, _ := json.Marshal(v)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_, _ = w.Write(b)
}

func writeOAuthError(w http.ResponseWriter, code int, errCode, desc string) {
	writeOAuthJSON(w, code, map[string]string{
		"error":             errCode,
		"error_description": desc,
	})
}

func (o *oauthServer) handleProtectedResourceMetadata(w http.ResponseWriter, r *http.Request) {
	base := o.baseURL(r)
	writeOAuthJSON(w, http.StatusOK, map[string]any{
		"resource":                 base + "/mcp",
		"authorization_servers":    []string{base},
		"bearer_methods_supported": []string{"header"},
		"scopes_supported":         []string{oauthScopeDefault},
	})
}

func (o *oauthServer) handleAuthServerMetadata(w http.ResponseWriter, r *http.Request) {
	base := o.baseURL(r)
	writeOAuthJSON(w, http.StatusOK, map[string]any{
		"issuer":                                base,
		"authorization_endpoint":                base + "/oauth/authorize",
		"token_endpoint":                        base + "/oauth/token",
		"registration_endpoint":                 base + "/oauth/register",
		"revocation_endpoint":                   base + "/oauth/revoke",
		"response_types_supported":              []string{"code"},
		"grant_types_supported":                 []string{"authorization_code", "refresh_token"},
		"code_challenge_methods_supported":      []string{"S256"},
		"token_endpoint_auth_methods_supported": []string{"none"},
		"scopes_supported":                      []string{oauthScopeDefault},
	})
}

func (o *oauthServer) handleRegister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeOAuthError(w, http.StatusMethodNotAllowed, "invalid_request", "use POST")
		return
	}
	var req struct {
		ClientName   string   `json:"client_name"`
		RedirectURIs []string `json:"redirect_uris"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req); err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_client_metadata", "invalid JSON")
		return
	}
	if len(req.RedirectURIs) == 0 {
		writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", "redirect_uris wajib diisi")
		return
	}
	for _, u := range req.RedirectURIs {
		if !isAllowedRedirectURI(u) {
			writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", "redirect_uri tidak diizinkan: "+u)
			return
		}
	}
	cid, err := randomHex(16)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "gagal membuat client_id")
		return
	}
	clientID := "lms_" + cid
	cl := oauthClient{
		ClientID:     clientID,
		ClientName:   strings.TrimSpace(req.ClientName),
		RedirectURIs: req.RedirectURIs,
		CreatedAt:    o.now().Unix(),
	}
	o.mu.Lock()
	o.clients[clientID] = cl
	err = o.saveLocked()
	o.mu.Unlock()
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "gagal menyimpan client")
		return
	}
	writeOAuthJSON(w, http.StatusCreated, map[string]any{
		"client_id":                  cl.ClientID,
		"client_name":                cl.ClientName,
		"redirect_uris":              cl.RedirectURIs,
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
		"token_endpoint_auth_method": "none",
	})
}

func (o *oauthServer) pruneLocked(now time.Time) {
	for k, p := range o.pending {
		if now.After(p.ExpiresAt) {
			delete(o.pending, k)
		}
	}
	for k, gs := range o.googleStates {
		if now.After(gs.ExpiresAt) {
			delete(o.googleStates, k)
		}
	}
	for k, c := range o.codes {
		if now.After(c.ExpiresAt) {
			delete(o.codes, k)
		}
	}
	unix := now.Unix()
	for k, t := range o.tokens {
		if unix > t.ExpiresAt {
			delete(o.tokens, k)
		}
	}
}

func (o *oauthServer) handleAuthorize(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		o.handleAuthorizeGet(w, r)
	case http.MethodPost:
		o.handleAuthorizePost(w, r)
	default:
		writeOAuthError(w, http.StatusMethodNotAllowed, "invalid_request", "use GET or POST")
	}
}

func (o *oauthServer) handleAuthorizeGet(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	responseType := q.Get("response_type")
	clientID := q.Get("client_id")
	redirectURI := q.Get("redirect_uri")
	state := q.Get("state")
	codeChallenge := q.Get("code_challenge")
	codeChallengeMethod := q.Get("code_challenge_method")
	scope := q.Get("scope")
	if scope == "" {
		scope = oauthScopeDefault
	}

	if responseType != "code" {
		writeOAuthError(w, http.StatusBadRequest, "unsupported_response_type", "only response_type=code supported")
		return
	}
	if !isAllowedRedirectURI(redirectURI) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "redirect_uri tidak valid")
		return
	}
	if codeChallenge == "" || codeChallengeMethod != "S256" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "PKCE S256 wajib")
		return
	}

	o.mu.Lock()
	o.pruneLocked(o.now())
	cl, ok := o.clients[clientID]
	if ok {
		matched := false
		for _, allowed := range cl.RedirectURIs {
			if allowed == redirectURI {
				matched = true
				break
			}
		}
		if !matched {
			o.mu.Unlock()
			writeOAuthError(w, http.StatusBadRequest, "invalid_request", "redirect_uri tidak cocok dengan client terdaftar")
			return
		}
	} else if clientID == "" {
		o.mu.Unlock()
		writeOAuthError(w, http.StatusBadRequest, "invalid_client", "client_id wajib diisi")
		return
	}
	o.mu.Unlock()

	reqID, err := randomHex(16)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "gagal membuat sesi login")
		return
	}
	passport, err := randomHex(16)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "gagal membuat passport")
		return
	}

	p := pendingAuthReq{
		ID:                  reqID,
		ClientID:            clientID,
		RedirectURI:         redirectURI,
		State:               state,
		CodeChallenge:       codeChallenge,
		CodeChallengeMethod: codeChallengeMethod,
		Scope:               scope,
		Passport:            passport,
		ExpiresAt:           o.now().Add(oauthPendingTTL),
	}
	o.mu.Lock()
	o.pending[reqID] = p
	o.mu.Unlock()

	clientLabel := cl.ClientName
	if clientLabel == "" {
		clientLabel = clientID
	}
	o.renderLoginPage(w, http.StatusOK, loginPageData{
		AuthReqID:     reqID,
		ClientName:    clientLabel,
		QuickEnabled:  o.quickLogin,
		QuickNeedsPIN: o.quickPIN != "",
		GoogleEnabled: o.google.enabled(),
		GoogleURL:     "/oauth/google/start?auth_req_id=" + url.QueryEscape(reqID),
		LaunchURL:     o.moodle.buildLaunchURL(passport),
		LMSURL:        o.moodle.baseURL,
		ErrorMsg:      "",
	})
}

func (o *oauthServer) handleQuickLogin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeOAuthError(w, http.StatusMethodNotAllowed, "invalid_request", "use POST")
		return
	}
	if !o.quickLogin {
		writeOAuthError(w, http.StatusNotFound, "invalid_request", "quick login tidak aktif")
		return
	}
	if err := r.ParseForm(); err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "form tidak valid")
		return
	}
	reqID := strings.TrimSpace(r.FormValue("auth_req_id"))
	pin := strings.TrimSpace(r.FormValue("pin"))

	o.mu.Lock()
	o.pruneLocked(o.now())
	p, ok := o.pending[reqID]
	cl := o.clients[p.ClientID]
	o.mu.Unlock()
	if !ok {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "sesi login tidak ditemukan atau sudah kedaluwarsa, ulangi dari MCP client")
		return
	}

	clientLabel := cl.ClientName
	if clientLabel == "" {
		clientLabel = p.ClientID
	}
	if o.quickPIN != "" && subtle.ConstantTimeCompare([]byte(pin), []byte(o.quickPIN)) != 1 {
		o.renderLoginPage(w, http.StatusBadRequest, loginPageData{
			AuthReqID:     reqID,
			ClientName:    clientLabel,
			QuickEnabled:  o.quickLogin,
			QuickNeedsPIN: true,
			GoogleEnabled: o.google.enabled(),
			GoogleURL:     "/oauth/google/start?auth_req_id=" + url.QueryEscape(reqID),
			LaunchURL:     o.moodle.buildLaunchURL(p.Passport),
			LMSURL:        o.moodle.baseURL,
			ErrorMsg:      "PIN salah.",
		})
		return
	}

	code, err := randomHex(24)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "gagal membuat authorization code")
		return
	}
	userID := "quick_owner"
	o.mu.Lock()
	delete(o.pending, reqID)
	o.users[userID] = oauthUser{
		UserID:    userID,
		AuthKind:  "quick",
		FullName:  "Owner (Quick Login)",
		Username:  "owner",
		UpdatedAt: o.now().Unix(),
	}
	o.codes[code] = authCodeRecord{
		Code:                code,
		ClientID:            p.ClientID,
		RedirectURI:         p.RedirectURI,
		CodeChallenge:       p.CodeChallenge,
		CodeChallengeMethod: p.CodeChallengeMethod,
		Scope:               p.Scope,
		UserID:              userID,
		ExpiresAt:           o.now().Add(oauthCodeTTL),
	}
	saveErr := o.saveLocked()
	o.mu.Unlock()
	if saveErr != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "gagal menyimpan sesi user")
		return
	}

	redir, err := url.Parse(p.RedirectURI)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "invalid stored redirect_uri")
		return
	}
	q := redir.Query()
	q.Set("code", code)
	if p.State != "" {
		q.Set("state", p.State)
	}
	redir.RawQuery = q.Encode()
	http.Redirect(w, r, redir.String(), http.StatusFound)
}

func (o *oauthServer) handleGoogleStart(w http.ResponseWriter, r *http.Request) {
	if !o.google.enabled() {
		writeOAuthError(w, http.StatusNotImplemented, "server_error", "Google OAuth belum dikonfigurasi")
		return
	}
	reqID := strings.TrimSpace(r.URL.Query().Get("auth_req_id"))
	o.mu.Lock()
	o.pruneLocked(o.now())
	_, ok := o.pending[reqID]
	o.mu.Unlock()
	if !ok {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "sesi login tidak ditemukan atau sudah kedaluwarsa")
		return
	}
	gState, err := randomHex(16)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "gagal membuat state Google OAuth")
		return
	}
	o.mu.Lock()
	o.googleStates[gState] = pendingGoogleState{
		AuthReqID: reqID,
		ExpiresAt: o.now().Add(oauthPendingTTL),
	}
	o.mu.Unlock()

	redirectURI := o.baseURL(r) + "/oauth/google/callback"
	q := url.Values{}
	q.Set("client_id", o.google.ClientID)
	q.Set("redirect_uri", redirectURI)
	q.Set("response_type", "code")
	q.Set("scope", "openid email profile")
	q.Set("state", gState)
	q.Set("prompt", "select_account")
	http.Redirect(w, r, o.google.AuthURL+"?"+q.Encode(), http.StatusFound)
}

func (o *oauthServer) handleGoogleCallback(w http.ResponseWriter, r *http.Request) {
	if !o.google.enabled() {
		writeOAuthError(w, http.StatusNotImplemented, "server_error", "Google OAuth belum dikonfigurasi")
		return
	}
	if errParam := r.URL.Query().Get("error"); errParam != "" {
		writeOAuthError(w, http.StatusBadRequest, "access_denied", "Google login dibatalkan: "+errParam)
		return
	}
	code := r.URL.Query().Get("code")
	gState := r.URL.Query().Get("state")
	if code == "" || gState == "" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "parameter code/state Google tidak lengkap")
		return
	}

	o.mu.Lock()
	o.pruneLocked(o.now())
	gs, ok := o.googleStates[gState]
	if ok {
		delete(o.googleStates, gState)
	}
	var p pendingAuthReq
	var pok bool
	if ok {
		p, pok = o.pending[gs.AuthReqID]
	}
	cl := o.clients[p.ClientID]
	o.mu.Unlock()
	if !ok || !pok {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "sesi Google OAuth tidak ditemukan atau sudah kedaluwarsa")
		return
	}

	clientLabel := cl.ClientName
	if clientLabel == "" {
		clientLabel = p.ClientID
	}
	rerender := func(msg string) {
		o.renderLoginPage(w, http.StatusBadRequest, loginPageData{
			AuthReqID:     p.ID,
			ClientName:    clientLabel,
			GoogleEnabled: o.google.enabled(),
			GoogleURL:     "/oauth/google/start?auth_req_id=" + url.QueryEscape(p.ID),
			LaunchURL:     o.moodle.buildLaunchURL(p.Passport),
			LMSURL:        o.moodle.baseURL,
			ErrorMsg:      msg,
		})
	}

	// Exchange authorization code with Google token endpoint.
	form := url.Values{}
	form.Set("code", code)
	form.Set("client_id", o.google.ClientID)
	form.Set("client_secret", o.google.ClientSecret)
	form.Set("redirect_uri", o.baseURL(r)+"/oauth/google/callback")
	form.Set("grant_type", "authorization_code")

	tokReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, o.google.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		rerender("Gagal menyiapkan permintaan ke Google.")
		return
	}
	tokReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	tokResp, err := o.httpCli.Do(tokReq)
	if err != nil {
		rerender("Gagal menghubungi server token Google.")
		return
	}
	defer tokResp.Body.Close()
	if tokResp.StatusCode < 200 || tokResp.StatusCode >= 300 {
		rerender("Penukaran kode Google gagal (HTTP " + fmt.Sprint(tokResp.StatusCode) + ").")
		return
	}
	var gTok struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(io.LimitReader(tokResp.Body, 1<<20)).Decode(&gTok); err != nil || gTok.AccessToken == "" {
		rerender("Respons token Google tidak valid.")
		return
	}

	// Fetch verified Google profile.
	uiReq, err := http.NewRequestWithContext(r.Context(), http.MethodGet, o.google.UserInfoURL, nil)
	if err != nil {
		rerender("Gagal menyiapkan permintaan profil Google.")
		return
	}
	uiReq.Header.Set("Authorization", "Bearer "+gTok.AccessToken)
	uiResp, err := o.httpCli.Do(uiReq)
	if err != nil {
		rerender("Gagal mengambil profil Google.")
		return
	}
	defer uiResp.Body.Close()
	if uiResp.StatusCode < 200 || uiResp.StatusCode >= 300 {
		rerender("Gagal membaca profil Google (HTTP " + fmt.Sprint(uiResp.StatusCode) + ").")
		return
	}
	var profile struct {
		Sub           string `json:"sub"`
		Email         string `json:"email"`
		EmailVerified bool   `json:"email_verified"`
		Name          string `json:"name"`
	}
	if err := json.NewDecoder(io.LimitReader(uiResp.Body, 1<<20)).Decode(&profile); err != nil || profile.Sub == "" {
		rerender("Data profil Google tidak valid.")
		return
	}
	if !profile.EmailVerified {
		rerender("Email Google belum terverifikasi.")
		return
	}
	if !o.google.isAllowed(profile.Email) {
		rerender("Akun Google " + profile.Email + " tidak ada di allowlist server ini.")
		return
	}

	authCode, err := randomHex(24)
	if err != nil {
		rerender("Gagal membuat authorization code.")
		return
	}
	userID := "google_" + profile.Sub
	fullName := profile.Name
	if fullName == "" {
		fullName = profile.Email
	}

	o.mu.Lock()
	delete(o.pending, p.ID)
	o.users[userID] = oauthUser{
		UserID:    userID,
		AuthKind:  "google",
		Email:     profile.Email,
		FullName:  fullName,
		Username:  profile.Email,
		UpdatedAt: o.now().Unix(),
	}
	o.codes[authCode] = authCodeRecord{
		Code:                authCode,
		ClientID:            p.ClientID,
		RedirectURI:         p.RedirectURI,
		CodeChallenge:       p.CodeChallenge,
		CodeChallengeMethod: p.CodeChallengeMethod,
		Scope:               p.Scope,
		UserID:              userID,
		ExpiresAt:           o.now().Add(oauthCodeTTL),
	}
	saveErr := o.saveLocked()
	o.mu.Unlock()
	if saveErr != nil {
		rerender("Gagal menyimpan sesi user.")
		return
	}

	redir, err := url.Parse(p.RedirectURI)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "invalid stored redirect_uri")
		return
	}
	q := redir.Query()
	q.Set("code", authCode)
	if p.State != "" {
		q.Set("state", p.State)
	}
	redir.RawQuery = q.Encode()
	http.Redirect(w, r, redir.String(), http.StatusFound)
}

func (o *oauthServer) handleAuthorizePost(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "form tidak valid")
		return
	}
	reqID := strings.TrimSpace(r.FormValue("auth_req_id"))
	rawToken := strings.TrimSpace(r.FormValue("launch_token"))

	o.mu.Lock()
	o.pruneLocked(o.now())
	p, ok := o.pending[reqID]
	cl := o.clients[p.ClientID]
	o.mu.Unlock()
	if !ok {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "sesi login tidak ditemukan atau sudah kedaluwarsa, ulangi dari MCP client")
		return
	}

	clientLabel := cl.ClientName
	if clientLabel == "" {
		clientLabel = p.ClientID
	}
	rerender := func(msg string) {
		o.renderLoginPage(w, http.StatusBadRequest, loginPageData{
			AuthReqID:     reqID,
			ClientName:    clientLabel,
			GoogleEnabled: o.google.enabled(),
			GoogleURL:     "/oauth/google/start?auth_req_id=" + url.QueryEscape(reqID),
			LaunchURL:     o.moodle.buildLaunchURL(p.Passport),
			LMSURL:        o.moodle.baseURL,
			ErrorMsg:      msg,
		})
	}

	parsed, err := parseLaunchToken(rawToken)
	if err != nil {
		rerender("Token tidak valid: " + err.Error())
		return
	}
	if want := o.moodle.expectedSiteID(p.Passport); subtle.ConstantTimeCompare([]byte(parsed.SiteID), []byte(want)) != 1 {
		rerender("Token ini bukan hasil dari tombol Login di halaman ini. Klik ulang tombol 1, login Google, lalu salin link yang baru.")
		return
	}

	siteInfo, err := o.moodle.getSiteInfo(r.Context(), parsed.Token)
	if err != nil {
		rerender("Gagal verifikasi token ke LMS Primakara: " + err.Error())
		return
	}

	encToken, err := o.encrypt(parsed.Token)
	if err != nil {
		rerender("Gagal mengenkripsi token.")
		return
	}
	userID := fmt.Sprintf("moodle_%d", siteInfo.UserID)
	code, err := randomHex(24)
	if err != nil {
		rerender("Gagal membuat authorization code.")
		return
	}

	o.mu.Lock()
	delete(o.pending, reqID)
	o.users[userID] = oauthUser{
		UserID:       userID,
		AuthKind:     "moodle",
		MoodleUserID: siteInfo.UserID,
		FullName:     siteInfo.FullName,
		Username:     siteInfo.Username,
		EncToken:     encToken,
		UpdatedAt:    o.now().Unix(),
	}
	o.codes[code] = authCodeRecord{
		Code:                code,
		ClientID:            p.ClientID,
		RedirectURI:         p.RedirectURI,
		CodeChallenge:       p.CodeChallenge,
		CodeChallengeMethod: p.CodeChallengeMethod,
		Scope:               p.Scope,
		UserID:              userID,
		ExpiresAt:           o.now().Add(oauthCodeTTL),
	}
	saveErr := o.saveLocked()
	o.mu.Unlock()
	if saveErr != nil {
		rerender("Gagal menyimpan sesi user.")
		return
	}

	redir, err := url.Parse(p.RedirectURI)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "invalid stored redirect_uri")
		return
	}
	q := redir.Query()
	q.Set("code", code)
	if p.State != "" {
		q.Set("state", p.State)
	}
	redir.RawQuery = q.Encode()
	http.Redirect(w, r, redir.String(), http.StatusFound)
}

func (o *oauthServer) handleToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeOAuthError(w, http.StatusMethodNotAllowed, "invalid_request", "use POST")
		return
	}
	params := map[string]string{}
	if strings.Contains(strings.ToLower(r.Header.Get("Content-Type")), "application/json") {
		_ = json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&params)
	} else {
		if err := r.ParseForm(); err != nil {
			writeOAuthError(w, http.StatusBadRequest, "invalid_request", "form tidak valid")
			return
		}
		for k, vals := range r.PostForm {
			if len(vals) > 0 {
				params[k] = vals[0]
			}
		}
	}

	grantType := params["grant_type"]
	switch grantType {
	case "authorization_code":
		o.issueFromCode(w, params)
	case "refresh_token":
		o.issueFromRefresh(w, params)
	default:
		writeOAuthError(w, http.StatusBadRequest, "unsupported_grant_type", "supported: authorization_code, refresh_token")
	}
}

func (o *oauthServer) issueFromCode(w http.ResponseWriter, params map[string]string) {
	code := params["code"]
	clientID := params["client_id"]
	redirectURI := params["redirect_uri"]
	verifier := params["code_verifier"]

	o.mu.Lock()
	o.pruneLocked(o.now())
	rec, ok := o.codes[code]
	if ok {
		delete(o.codes, code)
	}
	o.mu.Unlock()

	if !ok {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "authorization code tidak valid atau kedaluwarsa")
		return
	}
	if rec.ClientID != clientID || rec.RedirectURI != redirectURI {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "client_id atau redirect_uri tidak cocok")
		return
	}
	if !verifyPKCES256(verifier, rec.CodeChallenge) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "code_verifier PKCE tidak cocok")
		return
	}
	o.mintTokenPair(w, rec.UserID, rec.ClientID, rec.Scope)
}

func (o *oauthServer) issueFromRefresh(w http.ResponseWriter, params map[string]string) {
	rt := params["refresh_token"]
	if rt == "" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "refresh_token wajib diisi")
		return
	}
	h := hashToken(rt)
	o.mu.Lock()
	o.pruneLocked(o.now())
	rec, ok := o.tokens[h]
	if !ok || rec.Kind != "refresh" {
		o.mu.Unlock()
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "refresh_token tidak valid atau kedaluwarsa")
		return
	}
	if cid := params["client_id"]; cid != "" && cid != rec.ClientID {
		o.mu.Unlock()
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "client_id tidak cocok")
		return
	}
	// Rotate refresh token on use.
	delete(o.tokens, h)
	o.mu.Unlock()

	o.mintTokenPair(w, rec.UserID, rec.ClientID, rec.Scope)
}

func (o *oauthServer) mintTokenPair(w http.ResponseWriter, userID, clientID, scope string) {
	accessTok, err := randomHex(32)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "gagal membuat access token")
		return
	}
	refreshTok, err := randomHex(32)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "gagal membuat refresh token")
		return
	}
	now := o.now()
	o.mu.Lock()
	o.tokens[hashToken(accessTok)] = oauthTokenRecord{
		Hash:      hashToken(accessTok),
		Kind:      "access",
		UserID:    userID,
		ClientID:  clientID,
		Scope:     scope,
		ExpiresAt: now.Add(oauthAccessTTL).Unix(),
	}
	o.tokens[hashToken(refreshTok)] = oauthTokenRecord{
		Hash:      hashToken(refreshTok),
		Kind:      "refresh",
		UserID:    userID,
		ClientID:  clientID,
		Scope:     scope,
		ExpiresAt: now.Add(oauthRefreshTTL).Unix(),
	}
	err = o.saveLocked()
	o.mu.Unlock()
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "gagal menyimpan token")
		return
	}
	writeOAuthJSON(w, http.StatusOK, map[string]any{
		"access_token":  accessTok,
		"token_type":    "Bearer",
		"expires_in":    int(oauthAccessTTL.Seconds()),
		"refresh_token": refreshTok,
		"scope":         scope,
	})
}

func (o *oauthServer) handleRevoke(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeOAuthError(w, http.StatusMethodNotAllowed, "invalid_request", "use POST")
		return
	}
	_ = r.ParseForm()
	tok := r.PostFormValue("token")
	if tok != "" {
		h := hashToken(tok)
		o.mu.Lock()
		delete(o.tokens, h)
		_ = o.saveLocked()
		o.mu.Unlock()
	}
	w.WriteHeader(http.StatusOK)
}

// resolveAccessToken returns the authenticated user and their decrypted Moodle wstoken.
func (o *oauthServer) resolveAccessToken(bearer string) (oauthUser, string, bool) {
	if bearer == "" {
		return oauthUser{}, "", false
	}
	h := hashToken(bearer)
	o.mu.Lock()
	o.pruneLocked(o.now())
	rec, ok := o.tokens[h]
	if !ok || rec.Kind != "access" {
		o.mu.Unlock()
		return oauthUser{}, "", false
	}
	u, uok := o.users[rec.UserID]
	o.mu.Unlock()
	if !uok {
		return oauthUser{}, "", false
	}
	if u.AuthKind == "google" || u.AuthKind == "quick" || u.EncToken == "" {
		return u, "", true
	}
	wstoken, err := o.decrypt(u.EncToken)
	if err != nil {
		return oauthUser{}, "", false
	}
	return u, wstoken, true
}

type loginPageData struct {
	AuthReqID     string
	ClientName    string
	QuickEnabled  bool
	QuickNeedsPIN bool
	GoogleEnabled bool
	GoogleURL     string
	LaunchURL     string
	LMSURL        string
	ErrorMsg      string
}

var loginPageTmpl = template.Must(template.New("login").Parse(`<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hubungkan LMS Primakara MCP</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 24px 16px; background: #0f172a; color: #e2e8f0; display: flex; justify-content: center; }
  .card { width: 100%; max-width: 460px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 24px; box-shadow: 0 20px 40px rgba(0,0,0,.35); }
  h1 { font-size: 1.25rem; margin: 0 0 6px; }
  .sub { font-size: 0.9rem; color: #94a3b8; margin: 0 0 20px; }
  .step { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 14px; margin-bottom: 14px; }
  .step-title { font-size: 0.85rem; font-weight: 600; color: #cbd5e1; margin-bottom: 8px; }
  .btn { display: block; width: 100%; box-sizing: border-box; text-align: center; padding: 12px 14px; border-radius: 8px; font-weight: 600; font-size: 0.95rem; text-decoration: none; border: 0; cursor: pointer; }
  .btn-google { background: #f8fafc; color: #0f172a; }
  .btn-google:hover { background: #e2e8f0; }
  .btn-submit { background: #2563eb; color: #fff; margin-top: 10px; }
  .btn-submit:hover { background: #1d4ed8; }
  input[type="text"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #1e293b; color: #f8fafc; font-size: 0.9rem; }
  .hint { font-size: 0.8rem; color: #94a3b8; margin: 8px 0 0; line-height: 1.45; }
  .err { background: #450a0a; border: 1px solid #991b1b; color: #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 0.85rem; margin-bottom: 14px; }
  details { margin-top: 10px; }
  summary { cursor: pointer; color: #94a3b8; font-size: 0.85rem; padding: 4px 0; }
  code { background: #334155; padding: 1px 5px; border-radius: 4px; font-size: 0.82rem; }
</style>
</head>
<body>
  <main class="card">
    <h1>Hubungkan LMS Primakara</h1>
    <p class="sub">Aplikasi: <strong>{{.ClientName}}</strong></p>
    {{if .ErrorMsg}}<div class="err">{{.ErrorMsg}}</div>{{end}}
    {{if .QuickEnabled}}
    <form class="step" method="post" action="/oauth/quick">
      <div class="step-title">Hubungkan sekarang (1-klik)</div>
      <input type="hidden" name="auth_req_id" value="{{.AuthReqID}}">
      {{if .QuickNeedsPIN}}
      <input type="password" name="pin" placeholder="Masukkan PIN" autocomplete="off" required style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #475569;background:#1e293b;color:#f8fafc;font-size:0.9rem;margin-bottom:10px;">
      {{end}}
      <button class="btn btn-submit" type="submit" style="margin-top:0">Izinkan Akses</button>
      <p class="hint">Langsung terhubung ke {{.ClientName}} tanpa copy-paste token.</p>
    </form>
    {{end}}
    {{if .GoogleEnabled}}
    <div class="step">
      <div class="step-title">Login 1-Klik Google</div>
      <a class="btn btn-google" href="{{.GoogleURL}}">Login dengan Google</a>
      <p class="hint">Otomatis kembali ke {{.ClientName}} tanpa copy-paste token.</p>
    </div>
    {{end}}
    {{if or .QuickEnabled .GoogleEnabled}}
    <details>
      <summary>Alternatif: login per-akun via token Moodle</summary>
      <div class="step" style="margin-top:8px">
        <div class="step-title">Langkah 1: Login Google via SSO Primakara</div>
        <a class="btn btn-google" href="{{.LaunchURL}}" target="_blank" rel="noopener">Buka SSO Primakara</a>
        <p class="hint">Setelah halaman <strong>Confirmed</strong> di {{.LMSURL}}, salin link <code>moodlemobile://token=...</code>.</p>
      </div>
      <form class="step" method="post" action="/oauth/authorize">
        <div class="step-title">Langkah 2: Tempel link token</div>
        <input type="hidden" name="auth_req_id" value="{{.AuthReqID}}">
        <input type="text" name="launch_token" placeholder="moodlemobile://token=..." autocomplete="off" required>
        <button class="btn btn-submit" type="submit">Hubungkan Akun LMS</button>
      </form>
    </details>
    {{else}}
    <div class="step">
      <div class="step-title">Langkah 1: Login Google via SSO Primakara</div>
      <a class="btn btn-google" href="{{.LaunchURL}}" target="_blank" rel="noopener">Login dengan Google (SSO Primakara)</a>
      <p class="hint">Login pakai akun Google kampus di tab baru. Setelah muncul halaman <strong>Confirmed</strong> di {{.LMSURL}}, salin link pada tombol <em>Open the app / Klik di sini</em> (diawali <code>moodlemobile://token=...</code>).</p>
    </div>
    <form class="step" method="post" action="/oauth/authorize">
      <div class="step-title">Langkah 2: Tempel link token</div>
      <input type="hidden" name="auth_req_id" value="{{.AuthReqID}}">
      <input type="text" name="launch_token" placeholder="moodlemobile://token=..." autocomplete="off" required>
      <button class="btn btn-submit" type="submit">Hubungkan Akun LMS</button>
      <p class="hint">Password Google tidak pernah lewat server ini. Token disimpan terenkripsi (AES-256-GCM) dan hanya dipakai untuk membaca data LMS kamu.</p>
    </form>
    {{end}}
  </main>
</body>
</html>`))

func (o *oauthServer) renderLoginPage(w http.ResponseWriter, code int, data loginPageData) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = loginPageTmpl.Execute(w, data)
}
