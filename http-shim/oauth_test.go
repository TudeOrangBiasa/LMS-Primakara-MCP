package main

import (
	"crypto/md5"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func newFakeMoodleServer(t *testing.T, expectedToken string) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/webservice/rest/server.php" {
			http.NotFound(w, r)
			return
		}
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", 400)
			return
		}
		tok := r.PostFormValue("wstoken")
		fn := r.PostFormValue("wsfunction")
		if tok != expectedToken {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"exception": "moodle_exception",
				"errorcode": "invalidtoken",
				"message":   "Invalid token",
			})
			return
		}
		switch fn {
		case "core_webservice_get_site_info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"userid":   42,
				"fullname": "Budi Mahasiswa",
				"username": "2301010042",
			})
		case "core_calendar_get_action_events_by_timesort":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"events": []map[string]any{
					{
						"id":       101,
						"name":     "Tugas 1 Basis Data",
						"timesort": time.Now().Add(24 * time.Hour).Unix(),
						"url":      "https://lms.example/mod/assign/view.php?id=101",
						"course":   map[string]any{"fullname": "Basis Data", "shortname": "BD"},
						"action":   map[string]any{"name": "Add submission", "url": "https://lms.example/mod/assign/view.php?id=101&action=editsubmission", "actionable": true},
					},
				},
			})
		default:
			http.Error(w, "unexpected function: "+fn, 400)
		}
	}))
}

func makePKCE() (verifier, challenge string) {
	verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
	sum := sha256.Sum256([]byte(verifier))
	challenge = base64.RawURLEncoding.EncodeToString(sum[:])
	return verifier, challenge
}

func TestOAuthFullFlowAndMoodleTugas(t *testing.T) {
	const moodleTok = "abcdef0123456789abcdef0123456789"
	const privateTok = "SUPERSECRETPRIVATETOKEN12345678"

	moodleSrv := newFakeMoodleServer(t, moodleTok)
	defer moodleSrv.Close()

	stateDir := t.TempDir()
	cfg := config{
		bin:           filepath.Join(t.TempDir(), "unused-bin"),
		host:          "127.0.0.1",
		port:          0,
		health:        "/healthz",
		publicURL:     "http://100.89.113.62:8768",
		oauthEnabled:  true,
		authRequired:  true,
		oauthStateDir: stateDir,
		lmsURL:        moodleSrv.URL,
		oauthIssuerID: 3,
	}
	s, err := newShimWithOAuth(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()

	srv := httptest.NewServer(s)
	defer srv.Close()

	// 1. Metadata discovery
	res, err := http.Get(srv.URL + "/.well-known/oauth-authorization-server")
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("metadata status=%v err=%v", res, err)
	}
	var meta map[string]any
	_ = json.NewDecoder(res.Body).Decode(&meta)
	_ = res.Body.Close()
	if meta["issuer"] != cfg.publicURL {
		t.Fatalf("issuer=%v, want %s", meta["issuer"], cfg.publicURL)
	}

	// 2. Protected resource metadata
	res, err = http.Get(srv.URL + "/.well-known/oauth-protected-resource")
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("protected resource status=%v err=%v", res, err)
	}
	_ = res.Body.Close()

	// 3. Unauthenticated MCP call rejected with 401
	unauthRes, err := http.Post(srv.URL+"/mcp", "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = unauthRes.Body.Close()
	if unauthRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth status=%d, want 401", unauthRes.StatusCode)
	}
	if !strings.Contains(unauthRes.Header.Get("WWW-Authenticate"), "oauth-protected-resource") {
		t.Fatalf("missing resource_metadata in WWW-Authenticate: %q", unauthRes.Header.Get("WWW-Authenticate"))
	}

	// 4. Register client (reject bad URI, accept valid URI)
	badReg, _ := http.Post(srv.URL+"/oauth/register", "application/json", strings.NewReader(`{"redirect_uris":["javascript:alert(1)"]}`))
	if badReg.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad redirect_uri status=%d, want 400", badReg.StatusCode)
	}
	_ = badReg.Body.Close()

	regRes, err := http.Post(srv.URL+"/oauth/register", "application/json", strings.NewReader(`{"client_name":"Test Client","redirect_uris":["http://127.0.0.1:9999/cb"]}`))
	if err != nil || regRes.StatusCode != http.StatusCreated {
		t.Fatalf("register failed: %v %v", regRes, err)
	}
	var reg map[string]any
	_ = json.NewDecoder(regRes.Body).Decode(&reg)
	_ = regRes.Body.Close()
	clientID := reg["client_id"].(string)

	// 5. GET /oauth/authorize renders login page with launch URL and auth_req_id
	verifier, challenge := makePKCE()
	authURL := srv.URL + "/oauth/authorize?" + url.Values{
		"response_type":         {"code"},
		"client_id":             {clientID},
		"redirect_uri":          {"http://127.0.0.1:9999/cb"},
		"state":                 {"st123"},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
	}.Encode()
	pageRes, err := http.Get(authURL)
	if err != nil || pageRes.StatusCode != 200 {
		t.Fatalf("authorize GET status=%v err=%v", pageRes, err)
	}
	pageBytes, _ := io.ReadAll(pageRes.Body)
	_ = pageRes.Body.Close()
	pageHTML := string(pageBytes)

	reqIDMatch := regexp.MustCompile(`name="auth_req_id" value="([0-9a-f]+)"`).FindStringSubmatch(pageHTML)
	if reqIDMatch == nil {
		t.Fatalf("missing auth_req_id in login page")
	}
	authReqID := reqIDMatch[1]

	passportMatch := regexp.MustCompile(`passport=([0-9a-f]+)`).FindStringSubmatch(pageHTML)
	if passportMatch == nil {
		t.Fatalf("missing passport in launch URL")
	}
	passport := passportMatch[1]

	// 6. Craft moodlemobile://token=... with privatetoken included
	sum := md5.Sum([]byte(moodleSrv.URL + passport))
	siteID := hex.EncodeToString(sum[:])
	payload := base64.StdEncoding.EncodeToString([]byte(siteID + ":::" + moodleTok + ":::" + privateTok))
	launchLink := "moodlemobile://token=" + payload

	noRedirect := &http.Client{CheckRedirect: func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	postRes, err := noRedirect.PostForm(srv.URL+"/oauth/authorize", url.Values{
		"auth_req_id":  {authReqID},
		"launch_token": {launchLink},
	})
	if err != nil || postRes.StatusCode != http.StatusFound {
		t.Fatalf("authorize POST status=%v err=%v", postRes, err)
	}
	loc, err := url.Parse(postRes.Header.Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	code := loc.Query().Get("code")
	if code == "" || loc.Query().Get("state") != "st123" {
		t.Fatalf("unexpected redirect location: %s", loc.String())
	}

	// Ensure neither plaintext moodleTok nor privateTok is stored on disk.
	rawState, err := os.ReadFile(filepath.Join(stateDir, oauthStateFilename))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawState), moodleTok) || strings.Contains(string(rawState), privateTok) {
		t.Fatal("plaintext Moodle token or privatetoken leaked into oauth-state.json!")
	}

	// 7. Exchange code for access + refresh tokens (PKCE verified)
	tokRes, err := http.PostForm(srv.URL+"/oauth/token", url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"client_id":     {clientID},
		"redirect_uri":  {"http://127.0.0.1:9999/cb"},
		"code_verifier": {verifier},
	})
	if err != nil || tokRes.StatusCode != 200 {
		t.Fatalf("token exchange status=%v err=%v", tokRes, err)
	}
	var tokBody map[string]any
	_ = json.NewDecoder(tokRes.Body).Decode(&tokBody)
	_ = tokRes.Body.Close()
	accessTok := tokBody["access_token"].(string)
	refreshTok := tokBody["refresh_token"].(string)

	// 8. Call lms_tugas with OAuth access token -> hits fake Moodle REST
	mcpReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"lms_tugas","arguments":{}}}`))
	mcpReq.Header.Set("Content-Type", "application/json")
	mcpReq.Header.Set("Authorization", "Bearer "+accessTok)
	mcpRes, err := http.DefaultClient.Do(mcpReq)
	if err != nil || mcpRes.StatusCode != 200 {
		t.Fatalf("mcp lms_tugas status=%v err=%v", mcpRes, err)
	}
	mcpBytes, _ := io.ReadAll(mcpRes.Body)
	_ = mcpRes.Body.Close()
	if !strings.Contains(string(mcpBytes), "Tugas 1 Basis Data") || !strings.Contains(string(mcpBytes), "Budi Mahasiswa") {
		t.Fatalf("unexpected lms_tugas response: %s", string(mcpBytes))
	}

	// 9. Refresh token rotation
	refRes, err := http.PostForm(srv.URL+"/oauth/token", url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {refreshTok},
		"client_id":     {clientID},
	})
	if err != nil || refRes.StatusCode != 200 {
		t.Fatalf("refresh status=%v err=%v", refRes, err)
	}
	var refBody map[string]any
	_ = json.NewDecoder(refRes.Body).Decode(&refBody)
	_ = refRes.Body.Close()
	newRefresh := refBody["refresh_token"].(string)
	if newRefresh == "" || newRefresh == refreshTok {
		t.Fatal("refresh token was not rotated")
	}

	// 10. Revoke access token -> subsequent call returns 401
	revRes, _ := http.PostForm(srv.URL+"/oauth/revoke", url.Values{"token": {accessTok}})
	_ = revRes.Body.Close()
	afterRev, _ := http.NewRequest(http.MethodPost, srv.URL+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":8,"method":"tools/list"}`))
	afterRev.Header.Set("Authorization", "Bearer "+accessTok)
	afterRes, err := http.DefaultClient.Do(afterRev)
	if err != nil {
		t.Fatal(err)
	}
	_ = afterRes.Body.Close()
	if afterRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("after revoke status=%d, want 401", afterRes.StatusCode)
	}
}

func TestGoogleOAuthOneClickFlow(t *testing.T) {
	var currentEmail = "intruder@evil.com"
	fakeGoogle := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "g_acc_123"})
		case "/userinfo":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sub":            "999999",
				"email":          currentEmail,
				"email_verified": true,
				"name":           "Owner LMS",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer fakeGoogle.Close()

	dir := t.TempDir()
	fake := filepath.Join(dir, "fake-lms-mcp")
	if err := os.WriteFile(fake, []byte(fakeChild), 0o755); err != nil {
		t.Fatal(err)
	}
	s := newShim(config{bin: fake, host: "127.0.0.1", health: "/healthz", authRequired: true})
	o, err := newOAuthServer("https://lms-mcp.example", t.TempDir(), "", newMoodleClient("https://lms.example", 3), googleConfig{
		ClientID:      "g_client_id",
		ClientSecret:  "g_client_secret",
		AllowedEmails: parseAllowlist("owner@primakara.ac.id"),
		AuthURL:       fakeGoogle.URL + "/auth",
		TokenURL:      fakeGoogle.URL + "/token",
		UserInfoURL:   fakeGoogle.URL + "/userinfo",
	})
	if err != nil {
		t.Fatal(err)
	}
	s.oauth = o
	defer s.close()

	srv := httptest.NewServer(s)
	defer srv.Close()

	noRedirect := &http.Client{CheckRedirect: func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	}}

	regRes, err := http.Post(srv.URL+"/oauth/register", "application/json", strings.NewReader(`{"client_name":"ChatGPT","redirect_uris":["https://chatgpt.com/callback"]}`))
	if err != nil || regRes.StatusCode != http.StatusCreated {
		t.Fatalf("register failed: %v %v", regRes, err)
	}
	var reg map[string]any
	_ = json.NewDecoder(regRes.Body).Decode(&reg)
	_ = regRes.Body.Close()
	clientID := reg["client_id"].(string)

	verifier, challenge := makePKCE()
	startAuthorize := func() (authReqID, gState string) {
		authURL := srv.URL + "/oauth/authorize?" + url.Values{
			"response_type":         {"code"},
			"client_id":             {clientID},
			"redirect_uri":          {"https://chatgpt.com/callback"},
			"state":                 {"st-g"},
			"code_challenge":        {challenge},
			"code_challenge_method": {"S256"},
		}.Encode()
		res, err := http.Get(authURL)
		if err != nil || res.StatusCode != 200 {
			t.Fatalf("authorize GET failed: %v %v", res, err)
		}
		b, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		html := string(b)
		if !strings.Contains(html, "Login dengan Google") || !strings.Contains(html, "/oauth/google/start?auth_req_id=") {
			t.Fatalf("missing 1-click Google button in HTML")
		}
		m := regexp.MustCompile(`auth_req_id=([0-9a-f]+)`).FindStringSubmatch(html)
		if m == nil {
			t.Fatal("missing auth_req_id in Google start link")
		}
		authReqID = m[1]
		gStartRes, err := noRedirect.Get(srv.URL + "/oauth/google/start?auth_req_id=" + authReqID)
		if err != nil || gStartRes.StatusCode != http.StatusFound {
			t.Fatalf("google start failed: %v %v", gStartRes, err)
		}
		loc, _ := url.Parse(gStartRes.Header.Get("Location"))
		gState = loc.Query().Get("state")
		if gState == "" {
			t.Fatal("missing state in redirect to Google")
		}
		return authReqID, gState
	}

	// 1. Disallowed email must be rejected
	_, badState := startAuthorize()
	badCb, err := noRedirect.Get(srv.URL + "/oauth/google/callback?code=g1&state=" + badState)
	if err != nil || badCb.StatusCode != http.StatusBadRequest {
		t.Fatalf("disallowed email status=%v err=%v, want 400", badCb, err)
	}
	_ = badCb.Body.Close()

	// 2. Allowed email succeeds end-to-end and forwards MCP calls to shared stdio child
	currentEmail = "owner@primakara.ac.id"
	_, goodState := startAuthorize()
	goodCb, err := noRedirect.Get(srv.URL + "/oauth/google/callback?code=g2&state=" + goodState)
	if err != nil || goodCb.StatusCode != http.StatusFound {
		t.Fatalf("allowed email callback status=%v err=%v, want 302", goodCb, err)
	}
	cbLoc, _ := url.Parse(goodCb.Header.Get("Location"))
	code := cbLoc.Query().Get("code")
	if code == "" || cbLoc.Query().Get("state") != "st-g" {
		t.Fatalf("unexpected callback redirect: %s", cbLoc.String())
	}

	tokRes, err := http.PostForm(srv.URL+"/oauth/token", url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"client_id":     {clientID},
		"redirect_uri":  {"https://chatgpt.com/callback"},
		"code_verifier": {verifier},
	})
	if err != nil || tokRes.StatusCode != 200 {
		t.Fatalf("token exchange status=%v err=%v", tokRes, err)
	}
	var tokBody map[string]any
	_ = json.NewDecoder(tokRes.Body).Decode(&tokBody)
	_ = tokRes.Body.Close()
	accessTok := tokBody["access_token"].(string)

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":11,"method":"tools/list"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+accessTok)
	mcpRes, err := http.DefaultClient.Do(req)
	if err != nil || mcpRes.StatusCode != 200 {
		t.Fatalf("google-auth mcp call status=%v err=%v", mcpRes, err)
	}
	mcpBytes, _ := io.ReadAll(mcpRes.Body)
	_ = mcpRes.Body.Close()
	if !strings.Contains(string(mcpBytes), `"id":11`) || !strings.Contains(string(mcpBytes), `"method":"tools/list"`) {
		t.Fatalf("expected request forwarded to shared child, got: %s", string(mcpBytes))
	}
}

func TestQuickLoginOneClickFlow(t *testing.T) {
	dir := t.TempDir()
	fake := filepath.Join(dir, "fake-lms-mcp")
	if err := os.WriteFile(fake, []byte(fakeChild), 0o755); err != nil {
		t.Fatal(err)
	}
	s, err := newShimWithOAuth(config{
		bin:           fake,
		host:          "127.0.0.1",
		health:        "/healthz",
		publicURL:     "https://lms-mcp.example",
		oauthEnabled:  true,
		authRequired:  true,
		oauthStateDir: t.TempDir(),
		quickLogin:    true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	srv := httptest.NewServer(s)
	defer srv.Close()

	regRes, err := http.Post(srv.URL+"/oauth/register", "application/json", strings.NewReader(`{"client_name":"BB","redirect_uris":["https://tudebaliirl.getbb.app/cb"]}`))
	if err != nil || regRes.StatusCode != http.StatusCreated {
		t.Fatalf("register failed: %v %v", regRes, err)
	}
	var reg map[string]any
	_ = json.NewDecoder(regRes.Body).Decode(&reg)
	_ = regRes.Body.Close()
	clientID := reg["client_id"].(string)

	verifier, challenge := makePKCE()
	authURL := srv.URL + "/oauth/authorize?" + url.Values{
		"response_type":         {"code"},
		"client_id":             {clientID},
		"redirect_uri":          {"https://tudebaliirl.getbb.app/cb"},
		"state":                 {"st-q"},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
	}.Encode()
	pageRes, err := http.Get(authURL)
	if err != nil || pageRes.StatusCode != 200 {
		t.Fatalf("authorize GET failed: %v %v", pageRes, err)
	}
	b, _ := io.ReadAll(pageRes.Body)
	_ = pageRes.Body.Close()
	html := string(b)
	if !strings.Contains(html, "Izinkan Akses") || !strings.Contains(html, `action="/oauth/quick"`) {
		t.Fatalf("missing quick login button in HTML")
	}
	m := regexp.MustCompile(`name="auth_req_id" value="([0-9a-f]+)"`).FindStringSubmatch(html)
	if m == nil {
		t.Fatal("missing auth_req_id")
	}

	noRedirect := &http.Client{CheckRedirect: func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	postRes, err := noRedirect.PostForm(srv.URL+"/oauth/quick", url.Values{"auth_req_id": {m[1]}})
	if err != nil || postRes.StatusCode != http.StatusFound {
		t.Fatalf("quick POST status=%v err=%v", postRes, err)
	}
	loc, _ := url.Parse(postRes.Header.Get("Location"))
	code := loc.Query().Get("code")
	if code == "" || loc.Query().Get("state") != "st-q" {
		t.Fatalf("unexpected redirect: %s", loc.String())
	}

	tokRes, err := http.PostForm(srv.URL+"/oauth/token", url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"client_id":     {clientID},
		"redirect_uri":  {"https://tudebaliirl.getbb.app/cb"},
		"code_verifier": {verifier},
	})
	if err != nil || tokRes.StatusCode != 200 {
		t.Fatalf("token exchange failed: %v %v", tokRes, err)
	}
	var tokBody map[string]any
	_ = json.NewDecoder(tokRes.Body).Decode(&tokBody)
	_ = tokRes.Body.Close()

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":21,"method":"tools/list"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+tokBody["access_token"].(string))
	mcpRes, err := http.DefaultClient.Do(req)
	if err != nil || mcpRes.StatusCode != 200 {
		t.Fatalf("quick-auth mcp call status=%v err=%v", mcpRes, err)
	}
	mcpBytes, _ := io.ReadAll(mcpRes.Body)
	_ = mcpRes.Body.Close()
	if !strings.Contains(string(mcpBytes), `"id":21`) {
		t.Fatalf("expected forwarded MCP reply, got: %s", string(mcpBytes))
	}
}
