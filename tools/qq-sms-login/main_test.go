package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func fakeLoginProcess(t *testing.T, script string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "fake-gocq.sh")
	if err := os.WriteFile(path, []byte("#!/bin/sh\nset -eu\n"+script), 0755); err != nil {
		t.Fatal(err)
	}
	return path
}

func waitPhase(t *testing.T, supervisor *Supervisor, expected string) LoginState {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		state := supervisor.snapshot()
		if state.Phase == expected {
			return state
		}
		if state.Phase == PhaseError && expected != PhaseError {
			t.Fatalf("unexpected error while waiting for %s: %s", expected, state.Detail)
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s; current=%+v", expected, supervisor.snapshot())
	return LoginState{}
}

func TestSupervisorPasswordAndSMSFlow(t *testing.T) {
	binary := fakeLoginProcess(t, `
echo '账号已开启设备锁, 按 Enter 向手机 13800138000 发送短信验证码.'
read acknowledged
echo '请输入短信验证码： (Enter 提交)'
read code
if [ "$code" != "123456" ]; then
  echo '登录失败: 验证码错误'
  exit 1
fi
echo '登录成功'
sleep 30
`)
	supervisor := NewSupervisor(binary, t.TempDir())
	if err := supervisor.Start("123456789", "password-must-not-leak"); err != nil {
		t.Fatal(err)
	}
	initial := waitPhase(t, supervisor, PhaseAwaitingSMSRequest)
	if initial.MaskedPhone != "138****8000" {
		t.Fatalf("unexpected masked phone: %q", initial.MaskedPhone)
	}
	if strings.Contains(initial.MaskedPhone, "13800138000") {
		t.Fatal("full phone number exposed")
	}
	if err := supervisor.RequestSMS(); err != nil {
		t.Fatal(err)
	}
	waitPhase(t, supervisor, PhaseAwaitingSMSCode)
	if err := supervisor.SubmitSMS("123456"); err != nil {
		t.Fatal(err)
	}
	online := waitPhase(t, supervisor, PhaseOnline)
	if !online.Online || online.Account != "123456789" {
		t.Fatalf("unexpected online state: %+v", online)
	}
	configPath := filepath.Join(supervisor.dataDir, "123456789", "config.yml")
	if _, err := os.Stat(configPath); !os.IsNotExist(err) {
		t.Fatalf("temporary password config still exists: %v", err)
	}
	if strings.Contains(supervisor.snapshot().Detail, "password-must-not-leak") {
		t.Fatal("password leaked into public state")
	}
	if err := supervisor.Cancel(); err != nil {
		t.Fatal(err)
	}
}

func TestSupervisorTicketAndSMSChoiceFlow(t *testing.T) {
	binary := fakeLoginProcess(t, `
echo '请选择提交滑块ticket方式:'
read method
if [ "$method" != "2" ]; then
  echo '登录失败: 非人工 ticket 模式'
  exit 1
fi
echo '请前往该地址验证 -> https://ti.qq.com/safe/tools/captcha/test'
read ticket
if [ "$ticket" != "ticket-from-human" ]; then
  echo '登录失败: ticket 错误'
  exit 1
fi
echo '账号已开启设备锁，请选择验证方式:'
echo '1. 向手机 13800138000 发送短信验证码'
read sms_method
if [ "$sms_method" != "1" ]; then
  echo '登录失败: 未选择短信'
  exit 1
fi
echo '请输入短信验证码： (Enter 提交)'
read code
if [ "$code" != "123456" ]; then
  echo '登录失败: 验证码错误'
  exit 1
fi
echo '登录成功'
sleep 30
`)
	supervisor := NewSupervisor(binary, t.TempDir())
	if err := supervisor.Start("123456789", "another-secret"); err != nil {
		t.Fatal(err)
	}
	ticketState := waitPhase(t, supervisor, PhaseTicketRequired)
	if ticketState.VerifyURL != "https://ti.qq.com/safe/tools/captcha/test" {
		t.Fatalf("unexpected verify URL: %q", ticketState.VerifyURL)
	}
	if err := supervisor.SubmitTicket("ticket-from-human"); err != nil {
		t.Fatal(err)
	}
	waitPhase(t, supervisor, PhaseAwaitingSMSRequest)
	if err := supervisor.RequestSMS(); err != nil {
		t.Fatal(err)
	}
	waitPhase(t, supervisor, PhaseAwaitingSMSCode)
	if err := supervisor.SubmitSMS("123456"); err != nil {
		t.Fatal(err)
	}
	waitPhase(t, supervisor, PhaseOnline)
	_ = supervisor.Cancel()
}

func TestValidationAndStateSafety(t *testing.T) {
	supervisor := NewSupervisor("/does/not/exist", t.TempDir())
	if err := supervisor.Start("bad", "password"); err == nil {
		t.Fatal("expected invalid QQ number to fail")
	}
	if err := supervisor.Start("123456789", "contains\nnewline"); err == nil {
		t.Fatal("expected newline password to fail")
	}
	if err := supervisor.SubmitSMS("12"); err == nil {
		t.Fatal("expected short SMS code to fail")
	}
	if got := maskPhone("13800138000"); got != "138****8000" {
		t.Fatalf("unexpected phone mask: %q", got)
	}
	if got := safeVerifyURL("https://evil.example/steal"); got != "" {
		t.Fatalf("untrusted verification URL accepted: %q", got)
	}
	if got := safeVerifyURL("https://ti.qq.com/safe"); got == "" {
		t.Fatal("official QQ verification URL rejected")
	}
}

func TestSupervisorLimitsTimeoutAndHTTPHandler(t *testing.T) {
	// 1. 验证无空格设备锁文案不会越界，且 60s 短信冷却和 >5 次验证码尝试触发中止
	binary := fakeLoginProcess(t, `
echo '账号已开启设备锁，请选择验证方式:'
echo '1. 向手机13800138000 发送短信验证码'
read sms_method
echo '请输入短信验证码： (Enter 提交)'
while read code; do
  echo '请输入短信验证码： (Enter 提交)'
done
`)
	now := time.Unix(1700000000, 0)
	supervisor := NewSupervisor(binary, t.TempDir())
	supervisor.now = func() time.Time { return now }
	if err := supervisor.Start("123456789", "secret-pass"); err != nil {
		t.Fatal(err)
	}
	state := waitPhase(t, supervisor, PhaseAwaitingSMSRequest)
	if state.MaskedPhone != "138****8000" {
		t.Fatalf("expected masked phone without space, got %q", state.MaskedPhone)
	}
	if err := supervisor.RequestSMS(); err != nil {
		t.Fatal(err)
	}
	waitPhase(t, supervisor, PhaseAwaitingSMSCode)
	// 验证 Cancel 回收子进程后可立即重新启动（需推进模拟时钟避开 10s 启动节流）
	if err := supervisor.Cancel(); err != nil {
		t.Fatal(err)
	}
	now = now.Add(15 * time.Second)
	if err := supervisor.Start("123456789", "secret-pass"); err != nil {
		t.Fatalf("expected restart after cancel to succeed immediately: %v", err)
	}
	waitPhase(t, supervisor, PhaseAwaitingSMSRequest)
	now = now.Add(5 * time.Second)
	if err := supervisor.RequestSMS(); err == nil {
		t.Fatal("expected SMS cooldown error within 60 seconds")
	}
	now = now.Add(65 * time.Second)
	if err := supervisor.RequestSMS(); err != nil {
		t.Fatal(err)
	}
	waitPhase(t, supervisor, PhaseAwaitingSMSCode)
	for i := 0; i < 5; i++ {
		if err := supervisor.SubmitSMS("123456"); err != nil {
			t.Fatalf("unexpected error on attempt %d: %v", i+1, err)
		}
		waitPhase(t, supervisor, PhaseAwaitingSMSCode)
	}
	err := supervisor.SubmitSMS("123456")
	if err == nil || !strings.Contains(err.Error(), "尝试次数过多") {
		t.Fatalf("expected 6th SMS attempt to fail with retry limit, got %v", err)
	}
	waitPhase(t, supervisor, PhaseIdle)

	// 2. 验证超时自动清理与中止
	timeoutBin := fakeLoginProcess(t, `
echo '账号已开启设备锁, 按 Enter 向手机 13800138000 发送短信验证码.'
sleep 30
`)
	timeoutSup := NewSupervisor(timeoutBin, t.TempDir())
	timeoutSup.loginTimeout = 150 * time.Millisecond
	if err := timeoutSup.Start("987654321", "secret-pass"); err != nil {
		t.Fatal(err)
	}
	waitPhase(t, timeoutSup, PhaseError)
	if !strings.Contains(timeoutSup.snapshot().Detail, "超时") {
		t.Fatalf("expected timeout detail, got %q", timeoutSup.snapshot().Detail)
	}

	// 3. 验证 HTTP Handler 鉴权、Method 与健康检查
	handler := buildHandler(NewSupervisor("/does/not/exist", t.TempDir()), strings.Repeat("a", 32))
	reqHealth := httptest.NewRequest(http.MethodGet, "/health", nil)
	resHealth := httptest.NewRecorder()
	handler.ServeHTTP(resHealth, reqHealth)
	if resHealth.Code != http.StatusOK {
		t.Fatalf("expected /health 200, got %d", resHealth.Code)
	}

	reqNoAuth := httptest.NewRequest(http.MethodGet, "/v1/status", nil)
	resNoAuth := httptest.NewRecorder()
	handler.ServeHTTP(resNoAuth, reqNoAuth)
	if resNoAuth.Code != http.StatusUnauthorized {
		t.Fatalf("expected /v1/status 401, got %d", resNoAuth.Code)
	}

	reqBadMethod := httptest.NewRequest(http.MethodGet, "/v1/login", nil)
	reqBadMethod.Header.Set("Authorization", "Bearer "+strings.Repeat("a", 32))
	resBadMethod := httptest.NewRecorder()
	handler.ServeHTTP(resBadMethod, reqBadMethod)
	if resBadMethod.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected GET /v1/login 405, got %d", resBadMethod.Code)
	}
}
