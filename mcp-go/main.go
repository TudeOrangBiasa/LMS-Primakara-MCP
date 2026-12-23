package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

var (
	storageDir string
	lmsPath    string
	materiPath string
)

func initPaths() {
	exe, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, "lms-mcp: cannot locate executable:", err)
		os.Exit(1)
	}
	if filepath.Base(filepath.Dir(exe)) != "bin" {
		fmt.Fprintln(os.Stderr, "lms-mcp: expected to run from <root>/bin/, got:", exe)
		os.Exit(1)
	}
	root := filepath.Dir(filepath.Dir(exe))
	storageDir = filepath.Join(root, "scraper", "storage")
	lmsPath = filepath.Join(storageDir, "lms-latest.json")
	materiPath = filepath.Join(storageDir, "materi-latest.json")
}

type rpcRequest struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

var out = bufio.NewWriter(os.Stdout)

func send(v any) {
	b, _ := json.Marshal(v)
	out.Write(b)
	out.WriteByte('\n')
	out.Flush()
}

func reply(id json.RawMessage, result any) {
	send(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
}

func replyError(id json.RawMessage, code int, message string) {
	send(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": code, "message": message}})
}

func toolText(text string, isError bool) map[string]any {
	return map[string]any{
		"content": []any{map[string]any{"type": "text", "text": text}},
		"isError": isError,
	}
}

type kelas struct {
	Nama   string   `json:"nama"`
	Jadwal []string `json:"jadwal"`
}

type lmsData struct {
	ScrapedAt          string          `json:"scrapedAt"`
	Kelas              []kelas         `json:"kelas"`
	PendingAssignments json.RawMessage `json:"pendingAssignments"`
}

type materiItem struct {
	Course     string `json:"course"`
	ModuleName string `json:"moduleName"`
	Filename   string `json:"filename"`
	ViewURL    string `json:"viewUrl"`
}

type materiData struct {
	ScrapedAt string       `json:"scrapedAt"`
	Items     []materiItem `json:"items"`
}

type fileState int

const (
	stateOK fileState = iota
	stateMissing
	stateCorrupt
)

type lmsLoaded struct {
	data         lmsData
	pendingStr   string
	pendingList  []map[string]any
	pendingIsStr bool
}

func loadLms() (*lmsLoaded, fileState) {
	b, err := os.ReadFile(lmsPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, stateMissing
		}
		fmt.Fprintln(os.Stderr, "lms-mcp: read LMS cache:", err)
		return nil, stateCorrupt
	}
	var d lmsData
	if err := json.Unmarshal(b, &d); err != nil {
		fmt.Fprintln(os.Stderr, "lms-mcp: corrupt LMS cache JSON:", err)
		return nil, stateCorrupt
	}
	loaded := &lmsLoaded{data: d}
	var arr []map[string]any
	switch {
	case json.Unmarshal(d.PendingAssignments, &loaded.pendingStr) == nil:
		loaded.pendingIsStr = true
	case json.Unmarshal(d.PendingAssignments, &arr) == nil:
		loaded.pendingList = arr
	}
	return loaded, stateOK
}

func loadMateri() (*materiData, fileState) {
	b, err := os.ReadFile(materiPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, stateMissing
		}
		fmt.Fprintln(os.Stderr, "lms-mcp: read materi cache:", err)
		return nil, stateCorrupt
	}
	var m materiData
	if err := json.Unmarshal(b, &m); err != nil {
		fmt.Fprintln(os.Stderr, "lms-mcp: corrupt materi cache JSON:", err)
		return nil, stateCorrupt
	}
	return &m, stateOK
}

func fileTime(path string) string {
	st, err := os.Stat(path)
	if err != nil {
		return "-"
	}
	return st.ModTime().UTC().Format(time.RFC3339)
}

var hariOrder = []string{"Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu", "Minggu"}
var hariByWeekday = []string{"minggu", "senin", "selasa", "rabu", "kamis", "jumat", "sabtu"}

func cleanCourse(full string) string {
	var b strings.Builder
	depth := 0
	for _, r := range full {
		switch r {
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		default:
			if depth == 0 {
				b.WriteRune(r)
			}
		}
	}
	stripped := strings.TrimSpace(b.String())
	if parts := strings.Split(stripped, "-"); len(parts) > 1 {
		return strings.TrimSpace(parts[0])
	}
	return stripped
}

func jadwalText(d *lmsData, filter string) (string, bool) {
	norm := strings.ToLower(strings.TrimSpace(filter))
	var lines []string
	pushDay := func(hari string) {
		lower := strings.ToLower(hari)
		lines = append(lines, "== "+hari+" ==")
		found := false
		for _, k := range d.Kelas {
			var parts []string
			for _, j := range k.Jadwal {
				if strings.Contains(strings.ToLower(j), lower) {
					parts = append(parts, j)
				}
			}
			if len(parts) > 0 {
				found = true
				name := k.Nama
				if name == "" {
					name = "-"
				}
				lines = append(lines, fmt.Sprintf("- %s: %s", cleanCourse(name), strings.Join(parts, ", ")))
			}
		}
		if !found {
			lines = append(lines, "(tidak ada jadwal)")
		}
		lines = append(lines, "")
	}

	switch {
	case norm == "" || norm == "hari ini" || norm == "today":
		pushDay(hariByWeekday[int(time.Now().Weekday())])
	case norm == "semua" || norm == "all":
		for _, h := range hariOrder {
			pushDay(h)
		}
	default:
		matched := ""
		for _, h := range hariOrder {
			if strings.ToLower(h) == norm {
				matched = h
			}
		}
		if matched == "" {
			return fmt.Sprintf("Hari tidak dikenal: %q. Gunakan nama hari (Senin..Minggu), \"semua\", atau kosongkan untuk hari ini.", filter), false
		}
		pushDay(matched)
	}
	lines = append(lines, "Terakhir diperbarui: "+nullDash(d.ScrapedAt))
	return strings.TrimSpace(strings.Join(lines, "\n")), true
}

func nullDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}

func tugasText(loaded *lmsLoaded) string {
	var lines []string
	switch {
	case loaded.pendingIsStr:
		lines = append(lines, "Status: "+loaded.pendingStr)
	case len(loaded.pendingList) > 0:
		lines = append(lines, fmt.Sprintf("Ditemukan %d tugas pending:", len(loaded.pendingList)))
		for i, t := range loaded.pendingList {
			lines = append(lines, fmt.Sprintf("%d. %s | Mata kuliah: %s | Tenggat: %s",
				i+1, strVal(t["nama"]), strVal(t["course"]), strVal(t["deadline"])))
		}
	default:
		lines = append(lines, "Tidak ada tugas pending saat ini.")
	}
	lines = append(lines, "Terakhir diperbarui: "+nullDash(loaded.data.ScrapedAt))
	return strings.Join(lines, "\n")
}

func strVal(v any) string {
	if s, ok := v.(string); ok && s != "" {
		return s
	}
	return "-"
}

func normalize(s string) string {
	var b strings.Builder
	for _, r := range norm.NFD.String(strings.ToLower(s)) {
		if !unicode.Is(unicode.Mn, r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func materiText(d *materiData, query string) string {
	words := strings.Fields(normalize(query))
	var hits []materiItem
	for _, it := range d.Items {
		hay := normalize(it.Course + " " + it.ModuleName + " " + it.Filename)
		ok := true
		for _, w := range words {
			if !strings.Contains(hay, w) {
				ok = false
				break
			}
		}
		if ok {
			hits = append(hits, it)
		}
	}
	if len(hits) == 0 {
		return fmt.Sprintf("Tidak ada materi yang cocok dengan %q.", query)
	}
	lines := []string{fmt.Sprintf("%d materi cocok dengan %q:", len(hits), query)}
	shown := hits
	if len(shown) > 10 {
		shown = shown[:10]
		lines[0] = fmt.Sprintf("%d materi cocok dengan %q (menampilkan 10 pertama):", len(hits), query)
	}
	for i, it := range shown {
		fn := ""
		if it.Filename != "" {
			fn = " - " + it.Filename
		}
		lines = append(lines, fmt.Sprintf("%d. %s (%s)%s - %s", i+1, nullDash(it.ModuleName), nullDash(it.Course), fn, it.ViewURL))
	}
	return strings.Join(lines, "\n")
}

const noData = "Data LMS belum tersedia (file cache scraper tidak ditemukan). Jalankan scraper LMS dulu dengan kredensial di scraper/.env, lalu coba lagi."

func callTool(name string, args map[string]any) map[string]any {
	switch name {
	case "lms_status":
		loaded, st := loadLms()
		materi, mst := loadMateri()
		lines := []string{"Storage: " + storageDir}
		switch st {
		case stateOK:
			pending := "-"
			if loaded.pendingIsStr {
				pending = "status: " + loaded.pendingStr
			} else {
				pending = fmt.Sprintf("%d tugas pending", len(loaded.pendingList))
			}
			lines = append(lines, fmt.Sprintf("Cache LMS: ada (diperbarui %s, file mtime %s)", nullDash(loaded.data.ScrapedAt), fileTime(lmsPath)))
			lines = append(lines, fmt.Sprintf("  Kelas: %d, %s", len(loaded.data.Kelas), pending))
		case stateCorrupt:
			lines = append(lines, "Cache LMS: RUSAK (JSON tidak valid)")
		default:
			lines = append(lines, "Cache LMS: BELUM ADA")
		}
		switch mst {
		case stateOK:
			lines = append(lines, fmt.Sprintf("Cache materi: ada (diperbarui %s, %d item)", nullDash(materi.ScrapedAt), len(materi.Items)))
		case stateCorrupt:
			lines = append(lines, "Cache materi: RUSAK (JSON tidak valid)")
		default:
			lines = append(lines, "Cache materi: belum ada (opsional, aktif bila MATERI_ENABLED)")
		}
		return toolText(strings.Join(lines, "\n"), false)
	case "lms_jadwal", "lms_tugas":
		loaded, st := loadLms()
		if st == stateMissing {
			return toolText(noData, true)
		}
		if st == stateCorrupt {
			return toolText("Cache LMS rusak (JSON tidak valid). Jalankan scraper ulang.", true)
		}
		if name == "lms_jadwal" {
			hari, _ := args["hari"].(string)
			text, ok := jadwalText(&loaded.data, hari)
			return toolText(text, !ok)
		}
		return toolText(tugasText(loaded), false)
	case "lms_cari_materi":
		q, _ := args["query"].(string)
		if strings.TrimSpace(q) == "" {
			return toolText("Parameter query wajib diisi.", true)
		}
		m, st := loadMateri()
		if st == stateMissing {
			return toolText("Data materi belum tersedia (cache materi kosong). Aktifkan MATERI_ENABLED lalu jalankan sync materi.", true)
		}
		if st == stateCorrupt {
			return toolText("Cache materi rusak (JSON tidak valid). Jalankan sync materi ulang.", true)
		}
		return toolText(materiText(m, q), false)
	default:
		return toolText("Tool tidak dikenal: "+name, true)
	}
}

var toolsList = []any{
	map[string]any{
		"name":        "lms_jadwal",
		"description": "Jadwal kuliah LMS Primakara dari cache scraper. Kosongkan hari untuk hari ini, \"semua\" untuk Senin-Minggu penuh.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{"hari": map[string]any{"type": "string", "description": "Nama hari, \"semua\", atau kosong untuk hari ini"}}, "additionalProperties": false},
	},
	map[string]any{
		"name":        "lms_tugas",
		"description": "Daftar tugas/assignment LMS yang masih pending beserta tenggatnya.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false},
	},
	map[string]any{
		"name":        "lms_cari_materi",
		"description": "Cari materi kuliah (nama materi, nama file, mata kuliah) di cache materi scraper.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{"query": map[string]any{"type": "string", "description": "Kata kunci pencarian"}}, "required": []string{"query"}, "additionalProperties": false},
	},
	map[string]any{
		"name":        "lms_status",
		"description": "Status cache data LMS di server ini (ada/tidak, umur data, jumlah kelas/tugas/materi).",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false},
	},
}

func main() {
	initPaths()
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 1024*1024), 1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req rpcRequest
		if json.Unmarshal([]byte(line), &req) != nil {
			fmt.Fprintln(os.Stderr, "lms-mcp: ignoring malformed JSON line")
			continue
		}
		var params map[string]any
		if len(req.Params) > 0 {
			if err := json.Unmarshal(req.Params, &params); err != nil {
				if len(req.ID) > 0 {
					replyError(req.ID, -32602, "Invalid params")
				}
				continue
			}
		}
		hasID := len(req.ID) > 0
		switch req.Method {
		case "initialize":
			ver, _ := params["protocolVersion"].(string)
			if ver == "" {
				ver = "2024-11-05"
			}
			if hasID {
				reply(req.ID, map[string]any{
					"protocolVersion": ver,
					"capabilities":    map[string]any{"tools": map[string]any{}},
					"serverInfo":      map[string]any{"name": "lms-primakara", "version": "1.0.0"},
				})
			}
		case "ping":
			if hasID {
				reply(req.ID, map[string]any{})
			}
		case "tools/list":
			if hasID {
				reply(req.ID, map[string]any{"tools": toolsList})
			}
		case "tools/call":
			name, _ := params["name"].(string)
			args, _ := params["arguments"].(map[string]any)
			if hasID {
				reply(req.ID, callTool(name, args))
			}
		default:
			if hasID {
				replyError(req.ID, -32601, "Method tidak dikenal: "+req.Method)
			}
		}
	}
	if err := scanner.Err(); err != nil {
		fmt.Fprintln(os.Stderr, "lms-mcp: stdin read error:", err)
		os.Exit(1)
	}
}
