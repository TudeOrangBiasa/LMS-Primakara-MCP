// HTTP shim: bridge stdio lms-mcp ke Streamable HTTP buat BB gateway.
//
// Gateway hanya terima remote http, sedangkan lms-mcp itu stdio.
// Shim ini spawn SATU lms-mcp bersama (stateless: tiap call baca cache
// file), teruskan JSON-RPC POST /mcp, balas application/json. Stdlib saja.
//
// Porting perilaku dari /home/todayz/.local/bin/lms-mcp-shim.py (160 baris,
// stdlib Python). Perbedaan yang disengaja didokumentasikan di REPORT.md.
package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultBin    = "/srv/projects/LMS-Primakara-MCP/bin/lms-mcp"
	defaultHost   = "100.89.113.62"
	defaultPort   = 8768
	defaultHealth = "/healthz"
)

// initResult is the Python INIT_RESULT constant, returned verbatim for a
// client initialize (the child is only ensured alive, not forwarded to).
const initResult = `{"capabilities":{"tools":{}},"protocolVersion":"2024-11-05","serverInfo":{"name":"lms-primakara","version":"1.0.0"}}`

type config struct {
	bin           string
	host          string
	port          int
	health        string
	publicURL     string
	shimToken     string
	oauthEnabled  bool
	authRequired  bool
	oauthStateDir string
	oauthKey      string
	lmsURL               string
	oauthIssuerID        int
	googleClientID       string
	googleClientSecret   string
	googleAllowedEmails  string
	googleAllowedDomains string
	quickLogin           bool
	quickPIN             string
}

// configFromEnv is the boundary where environment input is parsed and
// validated. Defaults and variable names match the Python original,
// including LMS_SHIM_HEALTH which the Python module also reads.
func configFromEnv() (config, error) {
	cfg := config{
		bin:                  envOr("LMS_MCP_BIN", defaultBin),
		host:                 envOr("LMS_SHIM_HOST", defaultHost),
		port:                 defaultPort,
		health:               envOr("LMS_SHIM_HEALTH", defaultHealth),
		publicURL:            envOr("LMS_PUBLIC_URL", ""),
		shimToken:            envOr("LMS_SHIM_TOKEN", ""),
		oauthEnabled:         envBool("LMS_OAUTH_ENABLED", true),
		authRequired:         envBool("LMS_AUTH_REQUIRED", false),
		oauthStateDir:        envOr("LMS_OAUTH_STATE_DIR", ""),
		oauthKey:             envOr("LMS_OAUTH_KEY", ""),
		lmsURL:               envOr("LMS_URL", defaultLMSURL),
		oauthIssuerID:        defaultOAuthIssuerID,
		googleClientID:       envOr("GOOGLE_CLIENT_ID", ""),
		googleClientSecret:   envOr("GOOGLE_CLIENT_SECRET", ""),
		googleAllowedEmails:  envOr("GOOGLE_ALLOWED_EMAILS", ""),
		googleAllowedDomains: envOr("GOOGLE_ALLOWED_DOMAINS", ""),
		quickLogin:           envBool("LMS_QUICK_LOGIN", false),
		quickPIN:             envOr("LMS_QUICK_PIN", ""),
	}
	if raw := os.Getenv("LMS_SHIM_PORT"); raw != "" {
		port, err := strconv.Atoi(raw)
		if err != nil {
			return config{}, fmt.Errorf("LMS_SHIM_PORT %q: %w", raw, err)
		}
		cfg.port = port
	}
	if raw := os.Getenv("LMS_OAUTH_ISSUER_ID"); raw != "" {
		id, err := strconv.Atoi(raw)
		if err != nil || id <= 0 {
			return config{}, fmt.Errorf("LMS_OAUTH_ISSUER_ID %q: must be positive integer", raw)
		}
		cfg.oauthIssuerID = id
	}
	return cfg, nil
}

func envBool(key string, fallback bool) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	switch v {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// shim is the HTTP handler. It owns the shared session manager, mirroring
// the Python module-level _shared session, plus optional OAuth 2.1 auth.
type shim struct {
	mgr          *sessionManager
	health       string
	shimToken    string
	authRequired bool
	oauth        *oauthServer

	closeOnce sync.Once
}

func newShim(cfg config) *shim {
	return &shim{
		mgr:          newSessionManager(cfg.bin),
		health:       cfg.health,
		shimToken:    cfg.shimToken,
		authRequired: cfg.authRequired,
	}
}

func newShimWithOAuth(cfg config) (*shim, error) {
	s := newShim(cfg)
	if cfg.oauthEnabled {
		moodle := newMoodleClient(cfg.lmsURL, cfg.oauthIssuerID)
		gcfg := googleConfig{
			ClientID:       cfg.googleClientID,
			ClientSecret:   cfg.googleClientSecret,
			AllowedEmails:  parseAllowlist(cfg.googleAllowedEmails),
			AllowedDomains: parseAllowlist(cfg.googleAllowedDomains),
		}
		o, err := newOAuthServer(cfg.publicURL, cfg.oauthStateDir, cfg.oauthKey, moodle, gcfg)
		if err != nil {
			return nil, err
		}
		o.quickLogin = cfg.quickLogin
		o.quickPIN = cfg.quickPIN
		s.oauth = o
	}
	return s, nil
}

func (s *shim) close() {
	s.closeOnce.Do(func() { s.mgr.close() })
}

func marshalNoEscape(v any) (string, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return "", err
	}
	return strings.TrimSuffix(buf.String(), "\n"), nil
}

func (s *shim) writeJSON(w http.ResponseWriter, code int, v any) {
	body, err := marshalNoEscape(v)
	if err != nil {
		// Only reachable for values this program constructed itself;
		// fall back to a static parse-error shape.
		code = 500
		body = `{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"shim error: marshal"}}`
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.Header().Set("mcp-session-id", "shim-1")
	w.WriteHeader(code)
	_, _ = io.WriteString(w, body)
}

func (s *shim) writeEmpty(w http.ResponseWriter, code int) {
	w.Header().Set("Content-Length", "0")
	w.Header().Set("mcp-session-id", "shim-1")
	w.WriteHeader(code)
}

func errorBody(id json.RawMessage, code int, message string) map[string]any {
	return map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error":   map[string]any{"code": code, "message": message},
	}
}

func extractBearerToken(r *http.Request) (string, bool) {
	raw := strings.TrimSpace(r.Header.Get("Authorization"))
	if raw == "" {
		return "", false
	}
	parts := strings.SplitN(raw, " ", 2)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return "", true
	}
	return strings.TrimSpace(parts[1]), true
}

func (s *shim) writeUnauthorized(w http.ResponseWriter, r *http.Request) {
	if s.oauth != nil {
		meta := s.oauth.baseURL(r) + "/.well-known/oauth-protected-resource"
		w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer realm="lms-primakara", resource_metadata="%s"`, meta))
	} else {
		w.Header().Set("WWW-Authenticate", `Bearer realm="lms-primakara"`)
	}
	s.writeJSON(w, http.StatusUnauthorized, errorBody(nil, -32001, "unauthorized"))
}

func (s *shim) routeOAuth(w http.ResponseWriter, r *http.Request) bool {
	if s.oauth == nil {
		return false
	}
	switch r.URL.Path {
	case "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp":
		s.oauth.handleProtectedResourceMetadata(w, r)
		return true
	case "/.well-known/oauth-authorization-server":
		s.oauth.handleAuthServerMetadata(w, r)
		return true
	case "/oauth/register":
		s.oauth.handleRegister(w, r)
		return true
	case "/oauth/authorize":
		s.oauth.handleAuthorize(w, r)
		return true
	case "/oauth/quick":
		s.oauth.handleQuickLogin(w, r)
		return true
	case "/oauth/google/start":
		s.oauth.handleGoogleStart(w, r)
		return true
	case "/oauth/google/callback":
		s.oauth.handleGoogleCallback(w, r)
		return true
	case "/oauth/token":
		s.oauth.handleToken(w, r)
		return true
	case "/oauth/revoke":
		s.oauth.handleRevoke(w, r)
		return true
	default:
		return false
	}
}

type authIdentity struct {
	isOAuth bool
	user    oauthUser
	wstoken string
}

func (s *shim) authenticate(w http.ResponseWriter, r *http.Request) (authIdentity, bool) {
	bearer, hasAuthHeader := extractBearerToken(r)
	if !hasAuthHeader {
		if s.authRequired {
			s.writeUnauthorized(w, r)
			return authIdentity{}, false
		}
		return authIdentity{}, true
	}
	if bearer == "" {
		s.writeUnauthorized(w, r)
		return authIdentity{}, false
	}
	if s.shimToken != "" && subtle.ConstantTimeCompare([]byte(bearer), []byte(s.shimToken)) == 1 {
		return authIdentity{}, true
	}
	if s.oauth != nil {
		if u, wstok, ok := s.oauth.resolveAccessToken(bearer); ok {
			return authIdentity{isOAuth: true, user: u, wstoken: wstok}, true
		}
	}
	s.writeUnauthorized(w, r)
	return authIdentity{}, false
}

func (s *shim) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// r.URL.Path already excludes the query string, matching Python's
	// urllib.parse.urlparse(self.path).path.
	if s.routeOAuth(w, r) {
		return
	}
	switch r.Method {
	case http.MethodGet:
		if r.URL.Path == s.health {
			s.writeJSON(w, http.StatusOK, "ok")
			return
		}
		s.writeJSON(w, http.StatusMethodNotAllowed, errorBody(nil, -32000, "GET not supported by shim"))
	case http.MethodPost:
		id, ok := s.authenticate(w, r)
		if !ok {
			return
		}
		s.handlePost(w, r, id)
	case http.MethodDelete:
		if _, ok := s.authenticate(w, r); !ok {
			return
		}
		// Shared session is never torn down per client.
		s.writeEmpty(w, http.StatusOK)
	default:
		// Python's BaseHTTPRequestHandler answers 501 with an HTML page
		// for verbs without a do_* handler. We keep the 501 status and
		// answer JSON instead; see REPORT.md.
		s.writeJSON(w, http.StatusNotImplemented, errorBody(nil, -32000, "method not supported by shim"))
	}
}

func (s *shim) handleOAuthToolCall(ctx context.Context, payload map[string]json.RawMessage, id authIdentity) (any, bool) {
	if !id.isOAuth || s.oauth == nil || id.wstoken == "" {
		return nil, false
	}
	rawParams, ok := payload["params"]
	if !ok {
		return nil, false
	}
	var params struct {
		Name      string         `json:"name"`
		Arguments map[string]any `json:"arguments"`
	}
	if err := json.Unmarshal(rawParams, &params); err != nil {
		return nil, false
	}
	if params.Name != "lms_tugas" {
		return nil, false
	}
	filterCourse := ""
	if v, ok := params.Arguments["matkul"].(string); ok {
		filterCourse = v
	} else if v, ok := params.Arguments["course"].(string); ok {
		filterCourse = v
	}
	events, err := s.oauth.moodle.getPendingAssignments(ctx, id.wstoken, time.Now())
	if err != nil {
		var tokErr *MoodleTokenError
		msg := "Gagal mengambil tugas dari LMS Primakara: " + err.Error()
		if errors.As(err, &tokErr) {
			msg = "Token LMS Primakara kamu sudah tidak berlaku. Silakan reconnect / login ulang lewat OAuth."
		}
		return map[string]any{
			"content": []map[string]string{{"type": "text", "text": msg}},
			"isError": true,
		}, true
	}
	info := moodleSiteInfo{UserID: id.user.MoodleUserID, FullName: id.user.FullName, Username: id.user.Username}
	text := formatAssignmentsText(info, events, filterCourse)
	return map[string]any{
		"content": []map[string]string{{"type": "text", "text": text}},
	}, true
}

func (s *shim) handlePost(w http.ResponseWriter, r *http.Request, auth authIdentity) {
	raw, _ := io.ReadAll(r.Body)
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(raw, &payload); err != nil || payload == nil {
		// Invalid JSON, empty body, or a non-object payload (array,
		// scalar, null). Python crashes the handler thread on the last
		// three shapes; we return the parse-error shape instead.
		s.writeJSON(w, http.StatusBadRequest, errorBody(nil, -32700, "parse error"))
		return
	}

	// Client id with Python semantics: absent or explicit null counts as
	// "no id". For error bodies the id is whatever the client sent, or
	// null when absent/null.
	idRaw, hasIDField := payload["id"]
	clientID := json.RawMessage("null")
	hasID := false
	if hasIDField && string(idRaw) != "null" {
		clientID = idRaw
		hasID = true
	}

	method, methodIsStr := "", false
	if rawMethod, ok := payload["method"]; ok {
		if err := json.Unmarshal(rawMethod, &method); err == nil {
			methodIsStr = true
		}
	}

	fail := func(err error) {
		s.writeJSON(w, http.StatusInternalServerError, errorBody(clientID, -32603, fmt.Sprintf("shim error: %v", err)))
	}

	if methodIsStr && method == "initialize" {
		if _, err := s.mgr.get(); err != nil {
			fail(err)
			return
		}
		s.writeJSON(w, http.StatusOK, map[string]any{
			"jsonrpc": "2.0",
			"id":      clientID,
			"result":  json.RawMessage(initResult),
		})
		return
	}
	if methodIsStr && strings.HasPrefix(method, "notifications/") {
		s.writeEmpty(w, http.StatusAccepted)
		return
	}
	if methodIsStr && method == "tools/call" && hasID {
		if result, handled := s.handleOAuthToolCall(r.Context(), payload, auth); handled {
			s.writeJSON(w, http.StatusOK, map[string]any{
				"jsonrpc": "2.0",
				"id":      clientID,
				"result":  result,
			})
			return
		}
	}

	sess, err := s.mgr.get()
	if err != nil {
		fail(err)
		return
	}
	resp, ok, err := sess.request(payload, clientID, hasID)
	if err != nil {
		s.mgr.discard(sess)
		fail(err)
		return
	}
	if !ok {
		s.writeEmpty(w, http.StatusAccepted)
		return
	}
	s.writeJSON(w, http.StatusOK, resp)
}

func main() {
	cfg, err := configFromEnv()
	if err != nil {
		fmt.Fprintln(os.Stderr, "lms-mcp-shim:", err)
		os.Exit(1)
	}
	s, err := newShimWithOAuth(cfg)
	if err != nil {
		fmt.Fprintln(os.Stderr, "lms-mcp-shim:", err)
		os.Exit(1)
	}
	addr := net.JoinHostPort(cfg.host, strconv.Itoa(cfg.port))
	fmt.Printf("lms shim http://%s:%d/mcp bin=%s oauth=%v auth_required=%v google=%v quick=%v\n", cfg.host, cfg.port, cfg.bin, cfg.oauthEnabled, cfg.authRequired, cfg.googleClientID != "" && cfg.googleClientSecret != "", cfg.quickLogin)
	srv := &http.Server{Addr: addr, Handler: s}
	if err := srv.ListenAndServe(); err != nil {
		fmt.Fprintln(os.Stderr, "lms-mcp-shim:", err)
		os.Exit(1)
	}
}
