package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"strconv"
	"sync"
	"time"
)

// errChildClosed mirrors the Python RuntimeError("lms-mcp closed") raised
// when the child EOFs instead of answering a request.
var errChildClosed = errors.New("lms-mcp closed")

// initRequest is the handshake the Python shim sends to the child on spawn.
// Field order on the wire does not matter to the child (it parses JSON), but
// the id, method, and params match the Python INIT dict exactly.
const initRequest = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"bb-gateway-shim","version":"1"}}}` + "\n"

const initDone = `{"jsonrpc":"2.0","method":"notifications/initialized"}` + "\n"

// Session owns one shared stdio child, mirroring the Python Session class:
// spawn once, handshake in the constructor, then serialize request/response
// exchanges behind a mutex and remap ids via a counter starting at 1.
type Session struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	reader *bufio.Reader

	mu      sync.Mutex // serializes one request/response round trip
	counter int64      // guarded by mu; handshake used the literal id 1

	done    chan struct{} // closed by the Wait goroutine once reaped
	waitErr error         // written before done is closed

	closeOnce sync.Once
}

func newSession(bin string) (*Session, error) {
	cmd := exec.Command(bin)
	// Stderr nil connects the child to the null device, matching
	// subprocess.DEVNULL in the Python original.
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	s := &Session{
		cmd:     cmd,
		stdin:   stdin,
		reader:  bufio.NewReader(stdout),
		counter: 1,
		done:    make(chan struct{}),
	}
	go func() {
		s.waitErr = cmd.Wait()
		close(s.done)
	}()

	// Handshake: send INIT, discard one reply line, send INIT_ED.
	// The Python original ignores an EOF here and then fails writing
	// INIT_ED; we fail fast instead and let the caller retry on the next
	// request with a fresh spawn. This is the one documented improvement.
	if _, err := io.WriteString(s.stdin, initRequest); err != nil {
		s.close()
		return nil, err
	}
	if _, err := s.readLine(); err != nil {
		s.close()
		return nil, err
	}
	if _, err := io.WriteString(s.stdin, initDone); err != nil {
		s.close()
		return nil, err
	}
	return s, nil
}

// alive reports whether the child has not been reaped yet. It replaces the
// Python proc.poll() check in get_session().
func (s *Session) alive() bool {
	select {
	case <-s.done:
		return false
	default:
		return true
	}
}

// readLine reads one newline-terminated line. A partial final line followed
// by EOF is returned as a line, matching Python file.readline() semantics;
// a bare EOF with no bytes is errChildClosed.
func (s *Session) readLine() (string, error) {
	line, err := s.reader.ReadString('\n')
	if err != nil {
		if line != "" {
			return line, nil
		}
		if errors.Is(err, io.EOF) {
			return "", errChildClosed
		}
		return "", err
	}
	return line, nil
}

// request forwards payload with a remapped id and restores the client id on
// the response. hasID is false when the payload carries no usable id (absent
// or null), matching the Python `payload.get("id") is None` check; the
// caller then answers 202 without touching the child.
func (s *Session) request(payload map[string]json.RawMessage, clientID json.RawMessage, hasID bool) (resp map[string]json.RawMessage, ok bool, err error) {
	if !hasID {
		return nil, false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	s.counter++
	out := make(map[string]json.RawMessage, len(payload))
	for k, v := range payload {
		out[k] = v
	}
	out["id"] = json.RawMessage(strconv.FormatInt(s.counter, 10))
	line, mErr := marshalNoEscape(out)
	if mErr != nil {
		return nil, false, mErr
	}
	if _, wErr := io.WriteString(s.stdin, line+"\n"); wErr != nil {
		s.close()
		return nil, false, wErr
	}
	reply, rErr := s.readLine()
	if rErr != nil {
		// IO failure (EOF or broken pipe): the child is gone or unusable.
		// Reap it now so the next request spawns a fresh child instead of
		// racing the Wait goroutine. The failing request still returns an
		// error, exactly like Python raising RuntimeError.
		s.close()
		return nil, false, rErr
	}
	var decoded map[string]json.RawMessage
	if jErr := json.Unmarshal([]byte(reply), &decoded); jErr != nil {
		// Python also keeps the session on a malformed reply line (the
		// line was consumed; the child may still answer the next request).
		return nil, false, jErr
	}
	decoded["id"] = clientID
	return decoded, true, nil
}

// close closes stdin, waits up to 5s for the child to exit, then kills it,
// mirroring Session.close() in the Python original. Idempotent.
func (s *Session) close() {
	s.closeOnce.Do(func() {
		_ = s.stdin.Close()
		select {
		case <-s.done:
			return
		case <-time.After(5 * time.Second):
		}
		_ = s.cmd.Process.Kill()
		<-s.done
	})
}

// sessionManager holds the single shared Session, mirroring the Python
// _shared global guarded by _shared_lock. Spawning (including the blocking
// handshake) happens under the lock, so concurrent first requests spawn
// exactly one child.
type sessionManager struct {
	bin string

	mu  sync.Mutex
	cur *Session
}

func newSessionManager(bin string) *sessionManager {
	return &sessionManager{bin: bin}
}

func (m *sessionManager) get() (*Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cur != nil && m.cur.alive() {
		return m.cur, nil
	}
	if m.cur != nil {
		m.cur.close()
		m.cur = nil
	}
	s, err := newSession(m.bin)
	if err != nil {
		return nil, err
	}
	m.cur = s
	return s, nil
}

// discard forgets s if it is still the current session, so the next get
// spawns a fresh child. A newer session installed meanwhile is left alone.
func (m *sessionManager) discard(s *Session) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cur == s {
		m.cur = nil
	}
}

func (m *sessionManager) close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cur != nil {
		m.cur.close()
		m.cur = nil
	}
}
