package main

import (
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	defaultLMSURL        = "https://lms.primakara.ac.id"
	defaultOAuthIssuerID = 3
)

var (
	// Strict read-only allowlist matching src/services/moodleRest.ts.
	allowedMoodleFunctions = map[string]bool{
		"core_webservice_get_site_info":                true,
		"core_calendar_get_action_events_by_timesort":  true,
	}
	tokenErrorCodes = map[string]bool{
		"invalidtoken":        true,
		"invalidtokensession": true,
		"usernotfullysetup":   true,
		"suspended":           true,
	}
	launchTokenRe = regexp.MustCompile(`moodlemobile://token=([A-Za-z0-9+/=_%-]+)`)
	hex32Re       = regexp.MustCompile(`^[0-9a-f]{32}$`)
	moodleTokenRe = regexp.MustCompile(`^[A-Za-z0-9]{16,64}$`)
	witaZone      = time.FixedZone("WITA", 8*3600)
)

// MoodleTokenError signals that a user's wstoken is no longer valid and they must re-authenticate.
type MoodleTokenError struct {
	Code    string
	Message string
}

func (e *MoodleTokenError) Error() string {
	return fmt.Sprintf("moodle token error (%s): %s", e.Code, e.Message)
}

type parsedLaunchToken struct {
	SiteID string
	Token  string
}

type moodleSiteInfo struct {
	UserID   int    `json:"userid"`
	FullName string `json:"fullname"`
	Username string `json:"username"`
	SiteURL  string `json:"siteurl,omitempty"`
}

type moodleActionEvent struct {
	ID       int    `json:"id"`
	Name     string `json:"name"`
	TimeSort int64  `json:"timesort"`
	URL      string `json:"url"`
	Course   struct {
		FullName  string `json:"fullname"`
		ShortName string `json:"shortname"`
	} `json:"course"`
	Action struct {
		Name       string `json:"name"`
		URL        string `json:"url"`
		Actionable bool   `json:"actionable"`
	} `json:"action"`
	ModuleName string `json:"modulename"`
}

type moodleClient struct {
	baseURL  string
	issuerID int
	http     *http.Client
}

func newMoodleClient(baseURL string, issuerID int) *moodleClient {
	baseURL = strings.TrimRight(baseURL, "/")
	if baseURL == "" {
		baseURL = defaultLMSURL
	}
	if issuerID <= 0 {
		issuerID = defaultOAuthIssuerID
	}
	return &moodleClient{
		baseURL:  baseURL,
		issuerID: issuerID,
		http:     &http.Client{Timeout: 20 * time.Second},
	}
}

func (m *moodleClient) buildLaunchURL(passport string) string {
	q := url.Values{}
	q.Set("service", "moodle_mobile_app")
	q.Set("passport", passport)
	q.Set("urlscheme", "moodlemobile")
	q.Set("confirmed", "1")
	q.Set("oauthsso", strconv.Itoa(m.issuerID))
	return m.baseURL + "/admin/tool/mobile/launch.php?" + q.Encode()
}

func (m *moodleClient) expectedSiteID(passport string) string {
	sum := md5.Sum([]byte(m.baseURL + passport))
	return hex.EncodeToString(sum[:])
}

// parseLaunchToken extracts siteId and wstoken from a pasted moodlemobile://token=... link.
// Any trailing privatetoken segment is discarded immediately.
func parseLaunchToken(input string) (parsedLaunchToken, error) {
	match := launchTokenRe.FindStringSubmatch(strings.TrimSpace(input))
	if match == nil {
		return parsedLaunchToken{}, errors.New("format link harus mengandung moodlemobile://token=...")
	}
	raw, err := url.PathUnescape(match[1])
	if err != nil {
		return parsedLaunchToken{}, errors.New("encoding token tidak valid")
	}
	raw = strings.NewReplacer("-", "+", "_", "/").Replace(raw)
	if pad := len(raw) % 4; pad != 0 {
		raw += strings.Repeat("=", 4-pad)
	}
	decoded, err := base64.StdEncoding.DecodeString(raw)
	if err != nil {
		return parsedLaunchToken{}, errors.New("base64 token tidak valid")
	}
	parts := strings.Split(string(decoded), ":::")
	if len(parts) < 2 {
		return parsedLaunchToken{}, errors.New("struktur token Moodle tidak lengkap")
	}
	siteID, tok := parts[0], parts[1]
	if !hex32Re.MatchString(siteID) || !moodleTokenRe.MatchString(tok) {
		return parsedLaunchToken{}, errors.New("isi token Moodle tidak valid")
	}
	return parsedLaunchToken{SiteID: siteID, Token: tok}, nil
}

func (m *moodleClient) callWS(ctx context.Context, token, wsfunction string, args url.Values, out any) error {
	if !allowedMoodleFunctions[wsfunction] {
		return fmt.Errorf("fungsi Moodle tidak diizinkan: %s", wsfunction)
	}
	form := url.Values{}
	form.Set("wstoken", token)
	form.Set("wsfunction", wsfunction)
	form.Set("moodlewsrestformat", "json")
	for k, vals := range args {
		for _, v := range vals {
			form.Add(k, v)
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.baseURL+"/webservice/rest/server.php", strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := m.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d dari LMS Primakara", resp.StatusCode)
	}
	var errProbe struct {
		Exception string `json:"exception"`
		ErrorCode string `json:"errorcode"`
		Message   string `json:"message"`
	}
	if json.Unmarshal(body, &errProbe) == nil && errProbe.Exception != "" {
		code := errProbe.ErrorCode
		if code == "" {
			code = "unknown"
		}
		if tokenErrorCodes[code] {
			return &MoodleTokenError{Code: code, Message: errProbe.Message}
		}
		return fmt.Errorf("moodle error (%s): %s", code, errProbe.Message)
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("gagal parse respons LMS: %w", err)
	}
	return nil
}

func (m *moodleClient) getSiteInfo(ctx context.Context, token string) (moodleSiteInfo, error) {
	var info moodleSiteInfo
	err := m.callWS(ctx, token, "core_webservice_get_site_info", nil, &info)
	return info, err
}

func startOfTodayWITASeconds(now time.Time) int64 {
	t := now.In(witaZone)
	start := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, witaZone)
	return start.Unix()
}

func (m *moodleClient) getPendingAssignments(ctx context.Context, token string, now time.Time) ([]moodleActionEvent, error) {
	args := url.Values{}
	args.Set("timesortfrom", strconv.FormatInt(startOfTodayWITASeconds(now), 10))
	args.Set("limitnum", "50")
	var res struct {
		Events []moodleActionEvent `json:"events"`
	}
	if err := m.callWS(ctx, token, "core_calendar_get_action_events_by_timesort", args, &res); err != nil {
		return nil, err
	}
	events := res.Events
	sort.SliceStable(events, func(i, j int) bool {
		return events[i].TimeSort < events[j].TimeSort
	})
	return events, nil
}

func formatAssignmentsText(user moodleSiteInfo, events []moodleActionEvent, filterCourse string) string {
	filter := strings.ToLower(strings.TrimSpace(filterCourse))
	var matched []moodleActionEvent
	for _, ev := range events {
		if filter != "" {
			courseName := strings.ToLower(ev.Course.FullName + " " + ev.Course.ShortName)
			evName := strings.ToLower(ev.Name)
			if !strings.Contains(courseName, filter) && !strings.Contains(evName, filter) {
				continue
			}
		}
		matched = append(matched, ev)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Tugas pending untuk %s (%s)\n", user.FullName, user.Username)
	if len(matched) == 0 {
		b.WriteString("Tidak ada tugas pending yang cocok.")
		return b.String()
	}
	for i, ev := range matched {
		due := "-"
		if ev.TimeSort > 0 {
			due = time.Unix(ev.TimeSort, 0).In(witaZone).Format("02 Jan 2006 15:04 WITA")
		}
		course := ev.Course.FullName
		if course == "" {
			course = ev.Course.ShortName
		}
		link := ev.Action.URL
		if link == "" {
			link = ev.URL
		}
		fmt.Fprintf(&b, "\n%d. %s\n   Mata kuliah: %s\n   Deadline: %s\n", i+1, ev.Name, course, due)
		if link != "" {
			fmt.Fprintf(&b, "   Link: %s\n", link)
		}
	}
	return strings.TrimRight(b.String(), "\n")
}
