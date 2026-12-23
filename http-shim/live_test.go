package main

import (
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

// TestLiveSmoke drives the real /srv/projects/LMS-Primakara-MCP/bin/lms-mcp
// child over HTTP on the alt port 127.0.0.1:18768. It only calls read-only
// methods (initialize, tools/list, tools/call lms_status) which read the
// child's cache files. Gated behind LMS_LIVE_SMOKE=1 so the default
// `go test ./...` run stays hermetic.
func TestLiveSmoke(t *testing.T) {
	if os.Getenv("LMS_LIVE_SMOKE") != "1" {
		t.Skip("set LMS_LIVE_SMOKE=1 to run against the real lms-mcp binary")
	}
	bin := "/srv/projects/LMS-Primakara-MCP/bin/lms-mcp"
	if _, err := os.Stat(bin); err != nil {
		t.Skipf("real lms-mcp binary unavailable: %v", err)
	}

	cfg := config{bin: bin, host: "127.0.0.1", port: 18768, health: "/healthz"}
	s := newShim(cfg)
	ln, err := net.Listen("tcp", "127.0.0.1:18768")
	if err != nil {
		t.Fatalf("bind live alt port: %v", err)
	}
	srv := &http.Server{Handler: s}
	go func() { _ = srv.Serve(ln) }()
	defer func() {
		_ = srv.Close()
		s.close()
	}()

	e := &testEnv{base: "http://127.0.0.1:18768", shim: s, client: &http.Client{Timeout: 10 * time.Second}}

	res := e.do(t, "GET", "/healthz", "")
	if res.status != 200 || res.body != `"ok"` {
		t.Fatalf("live healthz status=%d body=%q", res.status, res.body)
	}

	res, decoded := postJSON(t, e, `{"jsonrpc":"2.0","id":99,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"live-smoke","version":"1"}}}`)
	if res.status != 200 || decoded["id"] != float64(99) {
		t.Fatalf("live initialize status=%d body=%s", res.status, res.body)
	}
	result := resultMap(t, decoded)
	serverInfo, _ := result["serverInfo"].(map[string]any)
	if serverInfo["name"] != "lms-primakara" {
		t.Fatalf("live initialize serverInfo=%v", serverInfo)
	}

	res, decoded = postJSON(t, e, `{"jsonrpc":"2.0","id":7,"method":"tools/list","params":{}}`)
	if res.status != 200 || decoded["id"] != float64(7) {
		t.Fatalf("live tools/list status=%d body[:200]=%.200s", res.status, res.body)
	}
	tools, _ := resultMap(t, decoded)["tools"].([]any)
	names := map[string]bool{}
	for _, raw := range tools {
		tool, _ := raw.(map[string]any)
		name, _ := tool["name"].(string)
		names[name] = true
	}
	for _, want := range []string{"lms_jadwal", "lms_tugas", "lms_cari_materi", "lms_status"} {
		if !names[want] {
			t.Errorf("live tools/list missing %q, got %v", want, names)
		}
	}

	res, decoded = postJSON(t, e, `{"jsonrpc":"2.0","id":"status-1","method":"tools/call","params":{"name":"lms_status","arguments":{}}}`)
	if res.status != 200 || decoded["id"] != "status-1" {
		t.Fatalf("live tools/call status=%d body[:200]=%.200s", res.status, res.body)
	}
	content, _ := resultMap(t, decoded)["content"].([]any)
	if len(content) == 0 {
		t.Fatalf("live lms_status empty content: %v", decoded["result"])
	}
	first, _ := content[0].(map[string]any)
	text, _ := first["text"].(string)
	if !strings.Contains(text, "Cache LMS") {
		t.Errorf("live lms_status text=%q, want it to mention Cache LMS", text)
	}
	t.Logf("live lms_status text:\n%s", text)

	// One more read-only call through the same shared child.
	res, decoded = postJSON(t, e, `{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"lms_jadwal","arguments":{"hari":"semua"}}}`)
	if res.status != 200 {
		t.Fatalf("live lms_jadwal status=%d body[:200]=%.200s", res.status, res.body)
	}
}
