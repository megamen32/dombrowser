package engine

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

func WithContextWorker(path string) Option {
	return func(e *Engine) error {
		dir, err := filepath.EvalSymlinks(path)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
		if err != nil {
			return err
		}
		var m struct {
			Name, Incognito string
			Background      struct {
				Worker string `json:"service_worker"`
			}
		}
		if !filepath.IsAbs(dir) || json.Unmarshal(data, &m) != nil || m.Name != "BezBrowser Context" || m.Incognito != "split" || m.Background.Worker != "context-worker.js" {
			return errors.New("expected split BezBrowser Context package")
		}
		e.contextExtension = path
		return nil
	}
}

// Chrome accepts extension installation only over the inherited pipe. Keep it
// open for the browser lifetime; the normal WebSocket owns all other traffic.
type extensionPipe struct{ childIn, send, read, childOut *os.File }

func newExtensionPipe() (*extensionPipe, error) {
	in, send, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	read, out, err := os.Pipe()
	if err != nil {
		in.Close()
		send.Close()
		return nil, err
	}
	return &extensionPipe{in, send, read, out}, nil
}
func (p *extensionPipe) configure(cmd *exec.Cmd) {
	cmd.ExtraFiles = []*os.File{p.childIn, p.childOut}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Pdeathsig = syscall.SIGKILL
}
func (p *extensionPipe) close() {
	p.childIn.Close()
	p.childOut.Close()
	p.send.Close()
	p.read.Close()
}
func (p *extensionPipe) load(path string, budget time.Duration) (string, error) {
	p.childIn.Close()
	p.childOut.Close()
	dir, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	b, err := json.Marshal(map[string]any{"id": 1, "method": "Extensions.loadUnpacked", "params": map[string]any{"path": dir, "enableInIncognito": true}})
	if err != nil {
		return "", err
	}
	if err = p.read.SetReadDeadline(time.Now().Add(budget)); err != nil {
		return "", err
	}
	if _, err = p.send.Write(append(b, 0)); err != nil {
		return "", err
	}
	b, err = bufio.NewReader(p.read).ReadBytes(0)
	if err != nil {
		return "", err
	}
	var reply struct {
		ID     int
		Result struct{ ID string }
	}
	if json.Unmarshal(b[:len(b)-1], &reply) != nil || reply.ID != 1 || len(reply.Result.ID) != 32 {
		return "", errors.New("Chrome refused the split BezBrowser extension")
	}
	return "chrome-extension://" + reply.Result.ID + "/context-worker.js", nil
}
