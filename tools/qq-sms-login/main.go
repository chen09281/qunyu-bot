package main

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	PhaseIdle              = "idle"
	PhaseStarting          = "starting"
	PhaseAwaitingSMSRequest = "awaiting_sms_request"
	PhaseSendingSMS        = "sending_sms"
	PhaseAwaitingSMSCode   = "awaiting_sms_code"
	PhaseTicketRequired    = "ticket_required"
	PhaseVerifying         = "verifying"
	PhaseOnline            = "online"
	PhaseError             = "error"
)

type LoginState struct {
	Phase       string `json:"phase"`
	Detail      string `json:"detail"`
	Account     string `json:"account,omitempty"`
	MaskedPhone string `json:"maskedPhone,omitempty"`
	VerifyURL   string `json:"verifyUrl,omitempty"`
	Online      bool   `json:"online"`
	UpdatedAt   int64  `json:"updatedAt"`
}

type Supervisor struct {
	mu            sync.Mutex
	state         LoginState
	cmd           *exec.Cmd
	stdin         io.WriteCloser
	exitDone      chan struct{}
	workDir       string
	configPath    string
	configRemoved bool
	smsMode       string
	smsAttempts   int
	binary        string
	dataDir       string
	eventURL      string
	eventSecret   string
	onebotToken   string
	signURL       string
	signKey       string
	signAuth      string
	loginTimeout  time.Duration
	lastStart     time.Time
	lastSMS       time.Time
	now           func() time.Time
}

func NewSupervisor(binary, dataDir string) *Supervisor {
	return &Supervisor{
		state:        LoginState{Phase: PhaseIdle, Detail: "尚未开始登录", UpdatedAt: time.Now().UnixMilli()},
		binary:       binary,
		dataDir:      dataDir,
		eventURL:     os.Getenv("ONEBOT_EVENT_URL"),
		eventSecret:  os.Getenv("ONEBOT_EVENT_SECRET"),
		onebotToken:  os.Getenv("ONEBOT_ACCESS_TOKEN"),
		signURL:      os.Getenv("QQ_SIGN_SERVER_URL"),
		signKey:      os.Getenv("QQ_SIGN_SERVER_KEY"),
		signAuth:     os.Getenv("QQ_SIGN_SERVER_AUTHORIZATION"),
		loginTimeout: 5 * time.Minute,
		now:          time.Now,
	}
}

var uinPattern = regexp.MustCompile(`^\d{5,20}$`)
var smsCodePattern = regexp.MustCompile(`^\d{6}$`)

func (s *Supervisor) snapshot() LoginState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

func (s *Supervisor) setState(phase, detail string) {
	s.mu.Lock()
	s.state.Phase = phase
	s.state.Detail = detail
	s.state.Online = phase == PhaseOnline
	s.state.UpdatedAt = s.now().UnixMilli()
	if phase != PhaseTicketRequired {
		s.state.VerifyURL = ""
	}
	s.mu.Unlock()
}

func (s *Supervisor) fail(detail string) {
	s.setState(PhaseError, detail)
}

func maskPhone(value string) string {
	var digits []rune
	for _, r := range value {
		if r >= '0' && r <= '9' {
			digits = append(digits, r)
		}
	}
	if len(digits) < 7 {
		return "***"
	}
	prefix := string(digits[:3])
	suffix := string(digits[len(digits)-4:])
	return prefix + "****" + suffix
}

func safeVerifyURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if len(raw) == 0 || len(raw) > 2048 {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	if host != "qq.com" && !strings.HasSuffix(host, ".qq.com") {
		return ""
	}
	return u.String()
}

func yamlQuoted(value string) string {
	return strconv.Quote(value)
}

func (s *Supervisor) config(uin, password string) string {
	var b strings.Builder
	b.WriteString("account:\n")
	b.WriteString("  uin: " + uin + "\n")
	b.WriteString("  password: " + yamlQuoted(password) + "\n")
	b.WriteString("  encrypt: false\n  status: 0\n")
	b.WriteString("  relogin:\n    delay: 3\n    interval: 3\n    max-times: 0\n")
	b.WriteString("  use-sso-address: true\n  allow-temp-session: false\n")
	if s.signURL != "" {
		b.WriteString("  sign-servers:\n")
		b.WriteString("    - url: " + yamlQuoted(s.signURL) + "\n")
		b.WriteString("      key: " + yamlQuoted(s.signKey) + "\n")
		b.WriteString("      authorization: " + yamlQuoted(s.signAuth) + "\n")
		b.WriteString("  rule-change-sign-server: 1\n  max-check-count: 0\n  sign-server-timeout: 60\n")
		b.WriteString("  auto-register: false\n  auto-refresh-token: false\n  refresh-interval: 40\n")
	}
	b.WriteString("heartbeat:\n  interval: 5\n")
	b.WriteString("message:\n  post-format: array\n  ignore-invalid-cqcode: false\n")
	b.WriteString("  force-fragment: false\n  fix-url: false\n  proxy-rewrite: ''\n")
	b.WriteString("  report-self-message: false\n  remove-reply-at: false\n  extra-reply-data: false\n")
	b.WriteString("  skip-mime-scan: false\n  convert-webp-image: false\n  http-timeout: 15\n")
	b.WriteString("output:\n  log-level: warn\n  log-aging: 15\n  log-force-new: true\n  log-colorful: false\n  debug: false\n")
	b.WriteString("database:\n  leveldb:\n    enable: true\n  sqlite3:\n    enable: false\n")
	b.WriteString("servers:\n  - http:\n      host: 0.0.0.0\n      port: 3000\n      timeout: 5\n")
	b.WriteString("      middlewares:\n        access-token: " + yamlQuoted(s.onebotToken) + "\n")
	b.WriteString("        filter: ''\n        rate-limit:\n          enabled: false\n          frequency: 1\n          bucket: 1\n")
	if s.eventURL != "" {
		b.WriteString("      post:\n        - url: " + yamlQuoted(s.eventURL) + "\n")
		b.WriteString("          secret: " + yamlQuoted(s.eventSecret) + "\n")
		b.WriteString("          max-retries: 3\n          retries-interval: 1500\n")
	}
	return b.String()
}

func (s *Supervisor) Start(uin, password string) error {
	if !uinPattern.MatchString(uin) {
		return errors.New("QQ 号格式不正确")
	}
	if len(password) == 0 || len(password) > 256 || strings.ContainsAny(password, "\r\n") {
		return errors.New("QQ 密码长度或格式不正确")
	}
	s.mu.Lock()
	if s.cmd != nil {
		s.mu.Unlock()
		return errors.New("已有登录流程正在进行，请先取消或等待完成")
	}
	if s.now().Sub(s.lastStart) < 10*time.Second {
		s.mu.Unlock()
		return errors.New("登录请求过于频繁，请稍后重试")
	}
	s.lastStart = s.now()
	workDir := filepath.Join(s.dataDir, uin)
	if err := os.MkdirAll(workDir, 0700); err != nil {
		s.mu.Unlock()
		return errors.New("无法创建登录数据目录")
	}
	configPath := filepath.Join(workDir, "config.yml")
	if err := os.WriteFile(configPath, []byte(s.config(uin, password)), 0600); err != nil {
		s.mu.Unlock()
		return errors.New("无法写入临时登录配置")
	}
	cmd := exec.Command(s.binary, "-faststart", "-c", configPath)
	cmd.Dir = workDir
	stdin, err := cmd.StdinPipe()
	if err != nil {
		s.mu.Unlock()
		return errors.New("无法建立登录输入管道")
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		s.mu.Unlock()
		return errors.New("无法建立登录输出管道")
	}
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = os.Remove(configPath)
		s.mu.Unlock()
		return errors.New("go-cqhttp 启动失败，请检查辅助服务镜像")
	}
	exitDone := make(chan struct{})
	s.cmd = cmd
	s.stdin = stdin
	s.exitDone = exitDone
	s.workDir = workDir
	s.configPath = configPath
	s.configRemoved = false
	s.smsMode = ""
	s.smsAttempts = 0
	s.state = LoginState{Phase: PhaseStarting, Detail: "正在启动 QQ 密码登录", Account: uin, UpdatedAt: s.now().UnixMilli()}
	s.mu.Unlock()
	password = ""

	go s.watchConfigCleanup(cmd, configPath)
	go s.readOutput(cmd, stdout, configPath)
	go s.waitForExit(cmd, exitDone)
	go s.watchTimeout(cmd)
	return nil
}

func (s *Supervisor) removeConfigOnce(configPath string) {
	if configPath == "" {
		return
	}
	s.mu.Lock()
	shouldRemove := false
	if s.configPath == configPath && !s.configRemoved {
		s.configRemoved = true
		shouldRemove = true
	}
	s.mu.Unlock()
	if shouldRemove {
		_ = os.Remove(configPath)
	}
}

func (s *Supervisor) removeCurrentConfig() {
	s.mu.Lock()
	configPath := s.configPath
	shouldRemove := configPath != "" && !s.configRemoved
	if shouldRemove {
		s.configRemoved = true
	}
	s.mu.Unlock()
	if shouldRemove {
		_ = os.Remove(configPath)
	}
}

func (s *Supervisor) watchConfigCleanup(cmd *exec.Cmd, configPath string) {
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	<-timer.C
	s.mu.Lock()
	same := s.cmd == cmd
	s.mu.Unlock()
	if same {
		s.removeConfigOnce(configPath)
	}
}

func (s *Supervisor) writeInput(value string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cmd == nil || s.stdin == nil {
		return errors.New("登录流程已结束，请重新开始")
	}
	_, err := io.WriteString(s.stdin, value+"\n")
	if err != nil {
		return errors.New("无法提交给登录协议端，请重新启动登录")
	}
	return nil
}

func (s *Supervisor) RequestSMS() error {
	s.mu.Lock()
	if s.state.Phase != PhaseAwaitingSMSRequest {
		s.mu.Unlock()
		return errors.New("当前不需要请求短信验证码")
	}
	if s.now().Sub(s.lastSMS) < 60*time.Second {
		s.mu.Unlock()
		return errors.New("短信请求间隔不得少于 60 秒")
	}
	s.lastSMS = s.now()
	mode := s.smsMode
	s.state.Phase = PhaseSendingSMS
	s.state.Detail = "正在请求腾讯发送短信验证码"
	s.state.UpdatedAt = s.now().UnixMilli()
	s.mu.Unlock()
	if mode == "choose" {
		return s.writeInput("1")
	}
	return s.writeInput("")
}

func (s *Supervisor) SubmitSMS(code string) error {
	if !smsCodePattern.MatchString(code) {
		return errors.New("请输入 6 位短信验证码")
	}
	s.mu.Lock()
	if s.state.Phase != PhaseAwaitingSMSCode {
		s.mu.Unlock()
		return errors.New("当前不需要提交短信验证码")
	}
	s.smsAttempts++
	if s.smsAttempts > 5 {
		s.mu.Unlock()
		_ = s.Cancel()
		return errors.New("短信验证码尝试次数过多，请重新登录")
	}
	s.state.Phase = PhaseVerifying
	s.state.Detail = "正在提交短信验证码并等待登录结果"
	s.state.UpdatedAt = s.now().UnixMilli()
	s.mu.Unlock()
	return s.writeInput(code)
}

func (s *Supervisor) SubmitTicket(ticket string) error {
	if len(ticket) == 0 || len(ticket) > 4096 || strings.ContainsAny(ticket, "\r\n") {
		return errors.New("ticket 长度或格式不正确")
	}
	s.mu.Lock()
	if s.state.Phase != PhaseTicketRequired {
		s.mu.Unlock()
		return errors.New("当前不需要提交 ticket")
	}
	s.state.Phase = PhaseVerifying
	s.state.Detail = "正在提交人工验证结果"
	s.state.UpdatedAt = s.now().UnixMilli()
	s.mu.Unlock()
	return s.writeInput(ticket)
}

func (s *Supervisor) Cancel() error {
	s.mu.Lock()
	if s.cmd == nil {
		s.state = LoginState{Phase: PhaseIdle, Detail: "已取消登录", UpdatedAt: s.now().UnixMilli()}
		s.mu.Unlock()
		return nil
	}
	cmd := s.cmd
	stdin := s.stdin
	configPath := s.configPath
	exitDone := s.exitDone
	s.state.Phase = PhaseIdle
	s.state.Detail = "已取消登录"
	s.state.Online = false
	s.state.UpdatedAt = s.now().UnixMilli()
	s.mu.Unlock()
	if stdin != nil {
		_ = stdin.Close()
	}
	s.removeConfigOnce(configPath)
	sigErr := cmd.Process.Signal(syscall.SIGTERM)
	if exitDone != nil {
		select {
		case <-exitDone:
		case <-time.After(2 * time.Second):
			_ = cmd.Process.Kill()
			<-exitDone
		}
	}
	if errors.Is(sigErr, os.ErrProcessDone) {
		return nil
	}
	return sigErr
}

func (s *Supervisor) watchTimeout(cmd *exec.Cmd) {
	s.mu.Lock()
	timeout := s.loginTimeout
	s.mu.Unlock()
	if timeout <= 0 {
		timeout = 5 * time.Minute
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	<-timer.C
	s.mu.Lock()
	current := s.cmd == cmd && s.state.Phase != PhaseOnline && s.state.Phase != PhaseIdle && s.state.Phase != PhaseError
	s.mu.Unlock()
	if current {
		s.fail("登录等待超时，请重新开始；若反复出现，请检查腾讯风控与协议可用性")
		_ = cmd.Process.Kill()
	}
}

func (s *Supervisor) waitForExit(cmd *exec.Cmd, exitDone chan struct{}) {
	defer close(exitDone)
	err := cmd.Wait()
	s.mu.Lock()
	if s.cmd == cmd {
		phase := s.state.Phase
		if phase != PhaseIdle && phase != PhaseError {
			if err != nil {
				s.state.Phase = PhaseError
				s.state.Detail = "go-cqhttp 已退出，请检查版本、签名服务和腾讯登录限制"
			} else if phase != PhaseOnline {
				s.state.Phase = PhaseError
				s.state.Detail = "登录流程已结束，请检查协议端状态后重试"
			}
			s.state.Online = false
			s.state.UpdatedAt = s.now().UnixMilli()
		}
		s.cmd = nil
		if s.stdin != nil {
			_ = s.stdin.Close()
			s.stdin = nil
		}
		s.exitDone = nil
	}
	configPath := s.configPath
	s.mu.Unlock()
	s.removeConfigOnce(configPath)
}

func (s *Supervisor) readOutput(cmd *exec.Cmd, stdout io.ReadCloser, configPath string) {
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 4096), 1024*1024)
	for scanner.Scan() {
		s.handleLine(scanner.Text())
	}
	s.removeConfigOnce(configPath)
}

func (s *Supervisor) handleLine(line string) {
	switch {
	case strings.Contains(line, "账号已开启设备锁, 按 Enter 向手机"):
		s.removeCurrentConfig()
		phone := ""
		if start := strings.Index(line, "手机"); start >= 0 {
			remainder := strings.TrimSpace(line[start+len("手机"):])
			if end := strings.Index(remainder, "发送短信"); end >= 0 {
				phone = strings.TrimSpace(remainder[:end])
			}
		}
		s.mu.Lock()
		s.smsMode = "enter"
		s.state.MaskedPhone = maskPhone(phone)
		s.mu.Unlock()
		s.setState(PhaseAwaitingSMSRequest, "腾讯要求短信设备验证，请请求发送验证码")
	case strings.Contains(line, "账号已开启设备锁，请选择验证方式"):
		s.removeCurrentConfig()
		s.mu.Lock()
		s.smsMode = "choose"
		s.mu.Unlock()
		s.setState(PhaseAwaitingSMSRequest, "腾讯要求设备验证，请选择短信验证")
	case strings.Contains(line, "1. 向手机") && strings.Contains(line, "发送短信验证码"):
		s.removeCurrentConfig()
		if start := strings.Index(line, "手机"); start >= 0 {
			remainder := strings.TrimSpace(line[start+len("手机"):])
			if end := strings.Index(remainder, "发送短信"); end >= 0 {
				s.mu.Lock()
				s.state.MaskedPhone = maskPhone(strings.TrimSpace(remainder[:end]))
				s.mu.Unlock()
			}
		}
	case strings.Contains(line, "请选择提交滑块ticket方式"):
		s.removeCurrentConfig()
		// 自动提交依赖 go-cqhttp 已停止维护的公共服务，明确改由用户完成官方验证后提交 ticket。
		go func() { _ = s.writeInput("2") }()
	case strings.Contains(line, "请前往该地址验证 ->"):
		s.removeCurrentConfig()
		start := strings.Index(line, "->") + 2
		verifyURL := safeVerifyURL(strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(line[start:]), "<-")))
		s.mu.Lock()
		s.state.VerifyURL = verifyURL
		s.mu.Unlock()
		if verifyURL != "" {
			s.setState(PhaseTicketRequired, "请打开腾讯官方验证页，完成后粘贴 ticket")
		}
	case strings.Contains(line, "请输入短信验证码"):
		s.removeCurrentConfig()
		s.setState(PhaseAwaitingSMSCode, "短信验证码已请求，请输入手机收到的 6 位验证码")
	case strings.Contains(line, "发送验证码失败"):
		s.removeCurrentConfig()
		s.fail("腾讯拒绝了短信发送请求，请稍后重试")
	case strings.Contains(line, "登录成功"):
		s.removeCurrentConfig()
		s.setState(PhaseOnline, "协议端报告登录成功，正在等待 OneBot 状态复核")
	case strings.Contains(line, "登录需要验证码"):
		s.removeCurrentConfig()
		s.fail("腾讯要求图片验证码，请取消后重试或改用扫码登录")
	case strings.Contains(line, "登录失败") || strings.Contains(line, "密码错误") || strings.Contains(line, "账号被限制登录"):
		s.removeCurrentConfig()
		s.fail("QQ 密码登录失败，请检查账号密码、风控提示和协议可用性")
	}
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, target any) error {
	r.Body = http.MaxBytesReader(w, r.Body, 8192)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return errors.New("请求 JSON 格式不正确")
	}
	return nil
}

func requirePost(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, errors.New("仅支持 POST"))
		return false
	}
	return true
}

func main() {
	token := os.Getenv("SMS_HELPER_TOKEN")
	if len(token) < 32 {
		log.Fatal("SMS_HELPER_TOKEN 至少需要 32 个字符")
	}
	binary := os.Getenv("GOCQ_BINARY")
	if binary == "" {
		binary = "/usr/local/bin/go-cqhttp"
	}
	dataDir := os.Getenv("GOCQ_DATA_DIR")
	if dataDir == "" {
		dataDir = "/data"
	}
	supervisor := NewSupervisor(binary, dataDir)
	addr := os.Getenv("LISTEN_ADDR")
	if addr == "" { addr = ":18080" }
	server := &http.Server{Addr: addr, Handler: buildHandler(supervisor, token), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		_ = supervisor.Cancel()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdownCtx)
	}()
	log.Printf("QQ 短信登录辅助服务已监听 %s（不输出任何账号凭据）", addr)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

func buildHandler(supervisor *Supervisor, token string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	authorized := func(handler http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			expected := "Bearer " + token
			if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte(expected)) != 1 {
				writeError(w, http.StatusUnauthorized, errors.New("辅助服务鉴权失败"))
				return
			}
			handler(w, r)
		}
	}
	mux.HandleFunc("/v1/status", authorized(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, supervisor.snapshot())
	}))
	mux.HandleFunc("/v1/login", authorized(func(w http.ResponseWriter, r *http.Request) {
		if !requirePost(w, r) { return }
		var input struct { UIN string `json:"uin"`; Password string `json:"password"` }
		if err := decodeJSON(w, r, &input); err != nil { writeError(w, 400, err); return }
		if err := supervisor.Start(input.UIN, input.Password); err != nil { writeError(w, 409, err); return }
		writeJSON(w, http.StatusAccepted, supervisor.snapshot())
	}))
	mux.HandleFunc("/v1/sms/request", authorized(func(w http.ResponseWriter, r *http.Request) {
		if !requirePost(w, r) { return }
		if err := supervisor.RequestSMS(); err != nil { writeError(w, 409, err); return }
		writeJSON(w, http.StatusAccepted, supervisor.snapshot())
	}))
	mux.HandleFunc("/v1/sms/verify", authorized(func(w http.ResponseWriter, r *http.Request) {
		if !requirePost(w, r) { return }
		var input struct { Code string `json:"code"` }
		if err := decodeJSON(w, r, &input); err != nil { writeError(w, 400, err); return }
		if err := supervisor.SubmitSMS(input.Code); err != nil { writeError(w, 409, err); return }
		writeJSON(w, http.StatusAccepted, supervisor.snapshot())
	}))
	mux.HandleFunc("/v1/ticket", authorized(func(w http.ResponseWriter, r *http.Request) {
		if !requirePost(w, r) { return }
		var input struct { Ticket string `json:"ticket"` }
		if err := decodeJSON(w, r, &input); err != nil { writeError(w, 400, err); return }
		if err := supervisor.SubmitTicket(input.Ticket); err != nil { writeError(w, 409, err); return }
		writeJSON(w, http.StatusAccepted, supervisor.snapshot())
	}))
	mux.HandleFunc("/v1/cancel", authorized(func(w http.ResponseWriter, r *http.Request) {
		if !requirePost(w, r) { return }
		if err := supervisor.Cancel(); err != nil { writeError(w, 409, err); return }
		writeJSON(w, http.StatusOK, supervisor.snapshot())
	}))
	return mux
}
