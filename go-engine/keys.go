package engine

import (
	"errors"
	"runtime"
	"strings"
	"unicode/utf8"

	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"
)

// Native names come from the original viewer/API. kb contains Chrome's key
// codes; Unicode arrow glyphs are text, not cursor-navigation events.
func keyAction(key string) (chromedp.Action[chromedp.Void], error) {
	if key == "" || len(key) > 96 {
		return nil, errors.New("unsupported key")
	}
	parts := strings.Split(key, "+")
	if len(parts) > 5 {
		return nil, errors.New("unsupported key combination")
	}
	var modifiers chromedp.Modifier
	for _, part := range parts[:len(parts)-1] {
		var bit chromedp.Modifier
		switch part {
		case "Control", "Ctrl":
			bit = chromedp.ModifierCtrl
		case "Meta", "Command":
			bit = chromedp.ModifierMeta
		case "Alt":
			bit = chromedp.ModifierAlt
		case "Shift":
			bit = chromedp.ModifierShift
		case "ControlOrMeta":
			if runtime.GOOS == "darwin" {
				bit = chromedp.ModifierMeta
			} else {
				bit = chromedp.ModifierCtrl
			}
		default:
			return nil, errors.New("unsupported key modifier")
		}
		if modifiers&bit != 0 {
			return nil, errors.New("duplicate key modifier")
		}
		modifiers |= bit
	}
	name := parts[len(parts)-1]
	special := map[string]string{
		"Enter": kb.Enter, "Escape": kb.Escape, "Tab": kb.Tab, "Space": " ", " ": " ",
		"Backspace": kb.Backspace, "Delete": kb.Delete,
		"ArrowLeft": kb.ArrowLeft, "ArrowRight": kb.ArrowRight, "ArrowUp": kb.ArrowUp, "ArrowDown": kb.ArrowDown,
		"Home": kb.Home, "End": kb.End, "PageUp": kb.PageUp, "PageDown": kb.PageDown,
	}
	value, ok := special[name]
	if !ok {
		if utf8.RuneCountInString(name) != 1 {
			return nil, errors.New("unsupported key")
		}
		r, _ := utf8.DecodeRuneInString(name)
		if r < 32 || r > 126 {
			return nil, errors.New("unsupported key")
		}
		value = name
		if modifiers&chromedp.ModifierShift != 0 {
			value = strings.ToUpper(value)
		} else if modifiers&(chromedp.ModifierCtrl|chromedp.ModifierMeta|chromedp.ModifierAlt) != 0 {
			value = strings.ToLower(value)
		}
	}
	return chromedp.KeyEvent(value, chromedp.KeyModifiers(modifiers)), nil
}
