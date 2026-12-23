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
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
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
	bin    string
	host   string
	port   int
	health string
}

// configFromEnv is the boundary where environment input is parsed and
// validated. Defaults and variable names match the Python original,
// including LMS_SHIM_HEALTH which the Python module also reads.
func configFromEnv() (config, error) {
	cfg := config{
		bin:    envOr("LMS_MCP_BIN", defaultBin),
		host:   envOr("LMS_SHIM_HOST", defaultHost),
		port:   defaultPort,
		health: envOr("LMS_SHIM_HEALTH", defaultHealth),
	}
	if raw := os.Getenv("LMS_SHIM_PORT"); raw != "" {
		port, err := strconv.Atoi(raw)
		if err != nil {
			return config{}, fmt.Errorf("LMS_SHIM_PORT %q: %w", raw, err)
		}
		cfg.port = port
	}
	return cfg, nil
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// shim is the HTTP handler. It owns the shared session manager, mirroring
// the Python module-level _shared session.
type shim struct {
	mgr    *sessionManager
	health string

	closeOnce sync.Once
}

func newShim(cfg config) *shim {
	return &shim{mgr: newSessionManager(cfg.bin), health: cfg.health}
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

func (s *shim) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// r.URL.Path already excludes the query string, matching Python's
	// urllib.parse.urlparse(self.path).path.
	switch r.Method {
	case http.MethodGet:
		if r.URL.Path == s.health {
			s.writeJSON(w, http.StatusOK, "ok")
			return
		}
		s.writeJSON(w, http.StatusMethodNotAllowed, errorBody(nil, -32000, "GET not supported by shim"))
	case http.MethodPost:
		s.handlePost(w, r)
	case http.MethodDelete:
		// Shared session is never torn down per client.
		s.writeEmpty(w, http.StatusOK)
	default:
		// Python's BaseHTTPRequestHandler answers 501 with an HTML page
		// for verbs without a do_* handler. We keep the 501 status and
		// answer JSON instead; see REPORT.md.
		s.writeJSON(w, http.StatusNotImplemented, errorBody(nil, -32000, "method not supported by shim"))
	}
}

func (s *shim) handlePost(w http.ResponseWriter, r *http.Request) {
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
	s := newShim(cfg)
	addr := net.JoinHostPort(cfg.host, strconv.Itoa(cfg.port))
	fmt.Printf("lms shim http://%s:%d/mcp bin=%s\n", cfg.host, cfg.port, cfg.bin)
	srv := &http.Server{Addr: addr, Handler: s}
	if err := srv.ListenAndServe(); err != nil {
		fmt.Fprintln(os.Stderr, "lms-mcp-shim:", err)
		os.Exit(1)
	}
}
