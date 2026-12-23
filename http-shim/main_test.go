package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// fakeChild is a controlled stdio MCP child. It logs every startup and
// every received line to $FAKE_LOG, echoes request ids back as seenId, and
// can be told via env to die on a chosen method (first time only, guarded
// by $FAKE_DIE_FILE) or to exit after N replies ($FAKE_EXIT_AFTER, where
// the handshake reply counts as the first).
const fakeChild = `#!/usr/bin/env python3
import json, os, sys, time
log = os.environ.get("FAKE_LOG", "")
die_file = os.environ.get("FAKE_DIE_FILE", "")
die_method = os.environ.get("FAKE_DIE_ON_METHOD", "")
exit_after = int(os.environ.get("FAKE_EXIT_AFTER", "0") or 0)
delay_ms = int(os.environ.get("FAKE_DELAY_MS", "0") or 0)
def logline(s):
    if log:
        with open(log, "a") as f:
            f.write(s + "\n")
logline("START pid=%d" % os.getpid())
count = 0
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    logline("RECV " + line)
    try:
        req = json.loads(line)
    except Exception:
        continue
    method = req.get("method")
    rid = req.get("id")
    if rid is None:
        continue
    if delay_ms:
        time.sleep(delay_ms / 1000.0)
    if die_method and method == die_method and die_file and not os.path.exists(die_file):
        open(die_file, "w").write("x")
        logline("DYING")
        sys.exit(3)
    if method == "initialize":
        resp = {"jsonrpc": "2.0", "id": rid, "result": {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}}, "serverInfo": {"name": "fake", "version": "0"}}}
    else:
        resp = {"jsonrpc": "2.0", "id": rid, "result": {"seenId": rid, "method": method, "params": req.get("params")}}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
    count += 1
    if exit_after and count >= exit_after:
        logline("EXIT_AFTER")
        sys.exit(0)
`

type testEnv struct {
	base    string
	logPath string
	shim    *shim
	client  *http.Client
}

func startTestShim(t *testing.T, extraEnv map[string]string) *testEnv {
	t.Helper()
	dir := t.TempDir()
	fake := filepath.Join(dir, "fake-lms-mcp")
	if err := os.WriteFile(fake, []byte(fakeChild), 0o755); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(dir, "fake.log")
	env := map[string]string{
		"FAKE_LOG":           logPath,
		"FAKE_DIE_FILE":      filepath.Join(dir, "died"),
		"FAKE_DIE_ON_METHOD": "",
		"FAKE_EXIT_AFTER":    "0",
		"FAKE_DELAY_MS":      "0",
	}
	for k, v := range extraEnv {
		env[k] = v
	}
	for k, v := range env {
		t.Setenv(k, v)
	}

	cfg := config{bin: fake, host: "127.0.0.1", port: 0, health: "/healthz"}
	s := newShim(cfg)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: s}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() {
		_ = srv.Close()
		s.close()
	})
	return &testEnv{base: "http://" + ln.Addr().String(), logPath: logPath, shim: s, client: &http.Client{Timeout: 10 * time.Second}}
}

func (e *testEnv) logLines(t *testing.T) []string {
	t.Helper()
	b, err := os.ReadFile(e.logPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		t.Fatal(err)
	}
	trimmed := strings.TrimRight(string(b), "\n")
	if trimmed == "" {
		return nil
	}
	return strings.Split(trimmed, "\n")
}

func (e *testEnv) recvLines(t *testing.T) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, line := range e.logLines(t) {
		if strings.HasPrefix(line, "RECV ") {
			var m map[string]any
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "RECV ")), &m); err != nil {
				t.Fatalf("fake log line not JSON: %q: %v", line, err)
			}
			out = append(out, m)
		}
	}
	return out
}

func (e *testEnv) startCount(t *testing.T) int {
	t.Helper()
	n := 0
	for _, line := range e.logLines(t) {
		if strings.HasPrefix(line, "START ") {
			n++
		}
	}
	return n
}

type httpResult struct {
	status int
	header http.Header
	body   string
}

func (e *testEnv) do(t *testing.T, method, path, body string) httpResult {
	t.Helper()
	req, err := http.NewRequest(method, e.base+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp, err := e.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return httpResult{status: resp.StatusCode, header: resp.Header, body: string(b)}
}

func postJSON(t *testing.T, e *testEnv, body string) (httpResult, map[string]any) {
	t.Helper()
	res := e.do(t, "POST", "/mcp", body)
	var decoded map[string]any
	if strings.TrimSpace(res.body) != "" {
		if err := json.Unmarshal([]byte(res.body), &decoded); err != nil {
			t.Fatalf("response body not a JSON object: %q: %v", res.body, err)
		}
	}
	return res, decoded
}

func resultMap(t *testing.T, decoded map[string]any) map[string]any {
	t.Helper()
	result, ok := decoded["result"].(map[string]any)
	if !ok {
		t.Fatalf("missing result object in %v", decoded)
	}
	return result
}

func TestHealthzAndGetNotSupported(t *testing.T) {
	e := startTestShim(t, nil)

	res := e.do(t, "GET", "/healthz", "")
	if res.status != 200 || res.body != `"ok"` {
		t.Fatalf("healthz: status=%d body=%q, want 200 %q", res.status, res.body, `"ok"`)
	}
	if ct := res.header.Get("Content-Type"); ct != "application/json" {
		t.Fatalf("healthz Content-Type=%q, want application/json", ct)
	}
	if sid := res.header.Get("mcp-session-id"); sid != "shim-1" {
		t.Fatalf("healthz mcp-session-id=%q, want shim-1", sid)
	}
	if got := e.startCount(t); got != 0 {
		t.Fatalf("healthz must not spawn a child, got %d spawns", got)
	}

	res = e.do(t, "GET", "/mcp", "")
	if res.status != 405 {
		t.Fatalf("GET /mcp status=%d, want 405", res.status)
	}
	_, decoded := postJSONShape(t, res.body)
	errObj, _ := decoded["error"].(map[string]any)
	if decoded["id"] != nil || errObj["code"] != float64(-32000) || errObj["message"] != "GET not supported by shim" {
		t.Fatalf("GET /mcp body=%q", res.body)
	}
}

func postJSONShape(t *testing.T, body string) (httpResult, map[string]any) {
	t.Helper()
	var decoded map[string]any
	if err := json.Unmarshal([]byte(body), &decoded); err != nil {
		t.Fatalf("invalid JSON %q: %v", body, err)
	}
	return httpResult{body: body}, decoded
}

func TestInitializeHandshake(t *testing.T) {
	e := startTestShim(t, nil)

	res, decoded := postJSON(t, e, `{"jsonrpc":"2.0","id":"abc-1","method":"initialize","params":{"protocolVersion":"2025-01-01","capabilities":{},"clientInfo":{"name":"test","version":"9"}}}`)
	if res.status != 200 {
		t.Fatalf("initialize status=%d body=%s", res.status, res.body)
	}
	if decoded["id"] != "abc-1" {
		t.Fatalf("initialize id=%v, want abc-1", decoded["id"])
	}
	result := resultMap(t, decoded)
	serverInfo, _ := result["serverInfo"].(map[string]any)
	if serverInfo["name"] != "lms-primakara" || serverInfo["version"] != "1.0.0" || result["protocolVersion"] != "2024-11-05" {
		t.Fatalf("initialize result=%v, want fixed INIT_RESULT", result)
	}
	if _, ok := result["capabilities"].(map[string]any)["tools"]; !ok {
		t.Fatalf("initialize result missing capabilities.tools: %v", result)
	}

	recv := e.recvLines(t)
	if len(recv) != 2 {
		t.Fatalf("child received %d lines, want handshake only (2): %v", len(recv), recv)
	}
	if recv[0]["method"] != "initialize" || recv[0]["id"] != float64(1) {
		t.Fatalf("first child line = %v, want initialize id=1", recv[0])
	}
	params, _ := recv[0]["params"].(map[string]any)
	clientInfo, _ := params["clientInfo"].(map[string]any)
	if params["protocolVersion"] != "2024-11-05" || clientInfo["name"] != "bb-gateway-shim" || clientInfo["version"] != "1" {
		t.Fatalf("handshake params=%v", params)
	}
	if recv[1]["method"] != "notifications/initialized" {
		t.Fatalf("second child line = %v, want notifications/initialized", recv[1])
	}
	if _, hasID := recv[1]["id"]; hasID {
		t.Fatalf("notifications/initialized must carry no id: %v", recv[1])
	}
	if got := e.startCount(t); got != 1 {
		t.Fatalf("child spawns=%d, want exactly 1", got)
	}
}

func TestRequestForwardingAndIDRemap(t *testing.T) {
	e := startTestShim(t, nil)

	res, decoded := postJSON(t, e, `{"jsonrpc":"2.0","id":42,"method":"tools/list","params":{"x":1}}`)
	if res.status != 200 || decoded["id"] != float64(42) {
		t.Fatalf("tools/list status=%d body=%s", res.status, res.body)
	}
	result := resultMap(t, decoded)
	if result["seenId"] != float64(2) {
		t.Fatalf("child saw id=%v, want 2 (counter 1 + first request)", result["seenId"])
	}
	if result["method"] != "tools/list" {
		t.Fatalf("child saw method=%v", result["method"])
	}
	params, _ := result["params"].(map[string]any)
	if params["x"] != float64(1) {
		t.Fatalf("child saw params=%v, want lossless forward", params)
	}

	res, decoded = postJSON(t, e, `{"jsonrpc":"2.0","id":"req-2","method":"ping"}`)
	if res.status != 200 || decoded["id"] != "req-2" {
		t.Fatalf("second request status=%d body=%s", res.status, res.body)
	}
	if got := resultMap(t, decoded)["seenId"]; got != float64(3) {
		t.Fatalf("child saw id=%v on second request, want 3", got)
	}
	if got := e.startCount(t); got != 1 {
		t.Fatalf("child spawns=%d, want 1 shared child", got)
	}
}

func TestConcurrentClientsRemapSerially(t *testing.T) {
	e := startTestShim(t, map[string]string{"FAKE_DELAY_MS": "25"})

	const n = 16
	var wg sync.WaitGroup
	errs := make(chan string, n)
	seen := make(chan float64, n)
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			var reqBody, wantID string
			if i%2 == 0 {
				reqBody = fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"tools/list"}`, 1000+i)
				wantID = strconv.Itoa(1000 + i)
			} else {
				reqBody = fmt.Sprintf(`{"jsonrpc":"2.0","id":"s-%d","method":"tools/list"}`, i)
				wantID = fmt.Sprintf("s-%d", i)
			}
			resp, err := e.client.Post(e.base+"/mcp", "application/json", strings.NewReader(reqBody))
			if err != nil {
				errs <- err.Error()
				return
			}
			defer resp.Body.Close()
			b, _ := io.ReadAll(resp.Body)
			var decoded map[string]any
			if err := json.Unmarshal(b, &decoded); err != nil {
				errs <- fmt.Sprintf("client %d: bad JSON %q", i, b)
				return
			}
			gotID := fmt.Sprintf("%v", decoded["id"])
			// JSON numbers decode as float64; %v of 1000 prints "1000".
			if gotID != wantID {
				errs <- fmt.Sprintf("client %d: response id=%v, want %s (body %s)", i, decoded["id"], wantID, b)
				return
			}
			result, _ := decoded["result"].(map[string]any)
			seenID, _ := result["seenId"].(float64)
			seen <- seenID
		}(i)
	}
	close(start)
	wg.Wait()
	close(errs)
	close(seen)
	for msg := range errs {
		t.Error(msg)
	}
	seenIDs := map[float64]bool{}
	for id := range seen {
		if seenIDs[id] {
			t.Errorf("child saw remapped id %v twice", id)
		}
		seenIDs[id] = true
	}
	if len(seenIDs) != n {
		t.Fatalf("child saw %d distinct remapped ids, want %d", len(seenIDs), n)
	}
	for want := float64(2); want < float64(2+n); want++ {
		if !seenIDs[want] {
			t.Errorf("child never saw remapped id %v", want)
		}
	}
	if got := e.startCount(t); got != 1 {
		t.Fatalf("child spawns=%d under concurrency, want exactly 1", got)
	}
}

func TestNotificationsAndNullIDReturn202(t *testing.T) {
	e := startTestShim(t, nil)

	for _, body := range []string{
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":5,"method":"notifications/cancelled","params":{}}`,
		`{"jsonrpc":"2.0","method":"ping"}`,
		`{"jsonrpc":"2.0","id":null,"method":"ping"}`,
	} {
		res := e.do(t, "POST", "/mcp", body)
		if res.status != 202 || res.body != "" {
			t.Fatalf("POST %s: status=%d body=%q, want 202 empty", body, res.status, res.body)
		}
		if sid := res.header.Get("mcp-session-id"); sid != "shim-1" {
			t.Fatalf("POST %s: mcp-session-id=%q, want shim-1", body, sid)
		}
	}
	// Only the internal handshake may have reached (or spawned) a child;
	// notifications are never forwarded.
	for _, line := range e.recvLines(t) {
		if strings.HasPrefix(fmt.Sprint(line["method"]), "notifications/") && line["method"] != "notifications/initialized" {
			t.Fatalf("notification was forwarded to child: %v", line)
		}
	}
	for _, line := range e.recvLines(t) {
		if line["method"] == "ping" {
			t.Fatalf("id-less ping was forwarded to child: %v", line)
		}
	}
}

func TestParseErrors(t *testing.T) {
	e := startTestShim(t, nil)
	for _, body := range []string{"", "{not json", "[1,2,3]", `"hello"`, "null", "42"} {
		res := e.do(t, "POST", "/mcp", body)
		if res.status != 400 {
			t.Fatalf("POST %q: status=%d body=%s, want 400", body, res.status, res.body)
		}
		_, decoded := postJSONShape(t, res.body)
		errObj, _ := decoded["error"].(map[string]any)
		if decoded["id"] != nil || errObj["code"] != float64(-32700) || errObj["message"] != "parse error" {
			t.Fatalf("POST %q: body=%s, want -32700 parse error with id null", body, res.body)
		}
	}
}

func TestDeleteDoesNotKillSession(t *testing.T) {
	e := startTestShim(t, nil)

	res, _ := postJSON(t, e, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	if res.status != 200 {
		t.Fatalf("setup request status=%d body=%s", res.status, res.body)
	}
	res = e.do(t, "DELETE", "/mcp", "")
	if res.status != 200 || res.body != "" || res.header.Get("mcp-session-id") != "shim-1" {
		t.Fatalf("DELETE: status=%d body=%q headers=%v", res.status, res.body, res.header)
	}
	res, decoded := postJSON(t, e, `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)
	if res.status != 200 || decoded["id"] != float64(2) {
		t.Fatalf("request after DELETE status=%d body=%s", res.status, res.body)
	}
	if got := e.startCount(t); got != 1 {
		t.Fatalf("child spawns=%d after DELETE, want still 1", got)
	}
}

func TestChildDeathMidRequest500ThenRestart(t *testing.T) {
	e := startTestShim(t, map[string]string{"FAKE_DIE_ON_METHOD": "tools/call"})

	res, decoded := postJSON(t, e, `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"lms_status"}}`)
	if res.status != 500 {
		t.Fatalf("dying request status=%d body=%s, want 500", res.status, res.body)
	}
	errObj, _ := decoded["error"].(map[string]any)
	if decoded["id"] != float64(9) || errObj["code"] != float64(-32603) || errObj["message"] != "shim error: lms-mcp closed" {
		t.Fatalf("dying request body=%s, want shim error: lms-mcp closed with id 9", res.body)
	}

	// Next request transparently spawns a fresh child: new handshake first.
	res, decoded = postJSON(t, e, `{"jsonrpc":"2.0","id":10,"method":"tools/list"}`)
	if res.status != 200 || decoded["id"] != float64(10) {
		t.Fatalf("request after death status=%d body=%s, want 200", res.status, res.body)
	}
	if got := resultMap(t, decoded)["seenId"]; got != float64(2) {
		t.Fatalf("restarted child saw id=%v, want counter reset to 2", got)
	}
	if got := e.startCount(t); got != 2 {
		t.Fatalf("child spawns=%d, want 2 (respawn after death)", got)
	}
	recv := e.recvLines(t)
	handshakes := 0
	for _, line := range recv {
		if line["method"] == "initialize" && line["id"] == float64(1) {
			handshakes++
		}
	}
	if handshakes != 2 {
		t.Fatalf("handshakes=%d, want 2 (one per spawn): %v", handshakes, recv)
	}
}

func TestChildDeathBetweenRequestsTransparentRestart(t *testing.T) {
	// EXIT_AFTER=2: handshake reply is 1, first real reply is 2, then exit.
	e := startTestShim(t, map[string]string{"FAKE_EXIT_AFTER": "2"})

	res, _ := postJSON(t, e, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	if res.status != 200 {
		t.Fatalf("first request status=%d body=%s", res.status, res.body)
	}

	// Wait until the fake child pid is actually gone so the poll check,
	// not the mid-request error path, is what recovers.
	var pid int
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		for _, line := range e.logLines(t) {
			if strings.HasPrefix(line, "START pid=") {
				fmt.Sscanf(line, "START pid=%d", &pid) //nolint:errcheck
			}
		}
		if pid > 0 && syscall.Kill(pid, 0) == syscall.ESRCH {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if pid == 0 || syscall.Kill(pid, 0) != syscall.ESRCH {
		t.Fatalf("fake child pid %d did not exit between requests", pid)
	}

	res, decoded := postJSON(t, e, `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)
	if res.status != 200 || decoded["id"] != float64(2) {
		t.Fatalf("request after between-request death status=%d body=%s, want transparent 200", res.status, res.body)
	}
	if got := e.startCount(t); got != 2 {
		t.Fatalf("child spawns=%d, want 2 after between-request death", got)
	}
}

func TestConfigFromEnv(t *testing.T) {
	t.Setenv("LMS_MCP_BIN", "")
	t.Setenv("LMS_SHIM_HOST", "")
	t.Setenv("LMS_SHIM_PORT", "")
	t.Setenv("LMS_SHIM_HEALTH", "")

	cfg, err := configFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.bin != defaultBin || cfg.host != defaultHost || cfg.port != defaultPort || cfg.health != defaultHealth {
		t.Fatalf("defaults=%+v", cfg)
	}

	t.Setenv("LMS_MCP_BIN", "/tmp/somewhere/lms-mcp")
	t.Setenv("LMS_SHIM_HOST", "127.0.0.1")
	t.Setenv("LMS_SHIM_PORT", "18768")
	t.Setenv("LMS_SHIM_HEALTH", "/health")
	cfg, err = configFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.bin != "/tmp/somewhere/lms-mcp" || cfg.host != "127.0.0.1" || cfg.port != 18768 || cfg.health != "/health" {
		t.Fatalf("overrides=%+v", cfg)
	}

	t.Setenv("LMS_SHIM_PORT", "not-a-port")
	if _, err := configFromEnv(); err == nil {
		t.Fatal("invalid LMS_SHIM_PORT must be an error")
	}
}

func TestSpawnFailureIs500ShimError(t *testing.T) {
	dir := t.TempDir()
	cfg := config{bin: filepath.Join(dir, "does-not-exist"), host: "127.0.0.1", health: "/healthz"}
	s := newShim(cfg)
	defer s.close()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: s}
	go func() { _ = srv.Serve(ln) }()
	defer func() { _ = srv.Close() }()

	e := &testEnv{base: "http://" + ln.Addr().String(), client: &http.Client{Timeout: 5 * time.Second}}
	res, decoded := postJSON(t, e, `{"jsonrpc":"2.0","id":3,"method":"tools/list"}`)
	if res.status != 500 {
		t.Fatalf("spawn failure status=%d body=%s, want 500", res.status, res.body)
	}
	errObj, _ := decoded["error"].(map[string]any)
	msg, _ := errObj["message"].(string)
	if decoded["id"] != float64(3) || errObj["code"] != float64(-32603) || !strings.HasPrefix(msg, "shim error: ") {
		t.Fatalf("spawn failure body=%s, want -32603 shim error with id 3", res.body)
	}
}
