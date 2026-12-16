package engine

import (
	"context"
	"os"
	"testing"
)

// Opt in on a deployment with its actual resolver and proxy settings.
func TestTrendsIcons(t *testing.T) {
	if os.Getenv("TRENDS_LIVE") != "1" {
		t.Skip("set TRENDS_LIVE=1")
	}
	rr, err := os.ReadFile(os.Getenv("RRWEB_BUNDLE"))
	if err != nil {
		t.Fatal(err)
	}
	codec, err := os.ReadFile(os.Getenv("STORAGE_CODEC_BUNDLE"))
	if err != nil {
		t.Fatal(err)
	}
	e, err := New(context.Background(), os.Getenv("CHROME_BIN"), []byte("demo"), 1, 1, WithPublicWeb(), WithRecorder(rr), WithResourceRewrite(generatedRewriter(t), ""), WithStorageCodec(codec))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	if err = s.EnableCommittedStorageTransfer(CommittedStorageTransferVersion); err != nil {
		t.Fatal(err)
	}
	if err = s.EnableSessionStorageTransfer(SessionStorageTransferVersion); err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	const url = "https://trends.google.com/trending?geo=US&q=brooke"
	if err = tab.Navigate("https://trends.google.com/"); err != nil {
		t.Fatal(err)
	}
	// The application checkpoints the initial profile before exposing its viewer.
	if _, err = s.StorageState(); err != nil {
		t.Fatal("initial profile", err)
	}
	if err = tab.Navigate(url); err != nil {
		t.Fatal(err)
	}
	out, err := tab.Evaluate(`await document.fonts.ready;
 const icon=[...document.querySelectorAll('span')].find(e=>e.innerText==='filter_alt'&&e.offsetWidth);
 return [...document.fonts].some(f=>f.family.includes('Google Symbols')&&f.status==='loaded') &&
   !!icon && icon.offsetWidth<=32`)
	if err != nil || out != "true" {
		t.Fatalf("Trends filter icon did not render: %s (%v)", out, err)
	}
	q, err := s.QuiesceManualSwitch(url)
	if err != nil {
		t.Fatal(err)
	}
	r, err := q.BeginCommittedRetirement()
	if err != nil {
		t.Fatal(err)
	}
	_, _, evidence, err := r.FinalState()
	if err != nil || !evidence.NetworkDisconnected || !evidence.SourceRetired {
		t.Fatalf("manual retirement: %+v (%v)", evidence, err)
	}
	if err = r.ValidateFinal(); err != nil {
		t.Fatal(err)
	}
}
