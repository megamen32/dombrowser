package engine

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"unicode/utf16"
	"unicode/utf8"
)

// JavaScript storage uses DOMString, including lone UTF-16 surrogates. Keep
// their original JSON representation instead of replacing them with U+FFFD.
func storageStringKey(raw json.RawMessage) (string, error) {
	if len(raw) < 2 || raw[0] != '"' || raw[len(raw)-1] != '"' || !json.Valid(raw) || !utf8.Valid(raw) {
		return "", errors.New("invalid storage string")
	}
	units := make([]uint16, 0, len(raw))
	for i := 1; i < len(raw)-1; {
		if raw[i] == '\\' {
			i++
			if i >= len(raw)-1 {
				return "", errors.New("invalid storage string")
			}
			switch raw[i] {
			case '"', '\\', '/':
				units = append(units, uint16(raw[i]))
				i++
			case 'b':
				units = append(units, 8)
				i++
			case 'f':
				units = append(units, 12)
				i++
			case 'n':
				units = append(units, 10)
				i++
			case 'r':
				units = append(units, 13)
				i++
			case 't':
				units = append(units, 9)
				i++
			case 'u':
				if i+5 > len(raw)-1 {
					return "", errors.New("invalid storage string")
				}
				var pair [2]byte
				if _, err := hex.Decode(pair[:], raw[i+1:i+5]); err != nil {
					return "", errors.New("invalid storage string")
				}
				units = append(units, binary.BigEndian.Uint16(pair[:]))
				i += 5
			default:
				return "", errors.New("invalid storage string")
			}
		} else {
			r, n := utf8.DecodeRune(raw[i:])
			i += n
			if r > 0xffff {
				a, b := utf16.EncodeRune(r)
				units = append(units, uint16(a), uint16(b))
			} else {
				units = append(units, uint16(r))
			}
		}
	}
	key := make([]byte, len(units)*2)
	for i, u := range units {
		binary.BigEndian.PutUint16(key[i*2:], u)
	}
	return string(key), nil
}
func (entry *StorageEntry) UnmarshalJSON(data []byte) error {
	var value struct {
		Name  json.RawMessage `json:"name"`
		Value json.RawMessage `json:"value"`
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&value); err != nil {
		return errors.New("invalid localStorage entry")
	}
	if _, err := storageStringKey(value.Name); err != nil {
		return err
	}
	if _, err := storageStringKey(value.Value); err != nil {
		return err
	}
	if json.Unmarshal(value.Name, &entry.Name) != nil || json.Unmarshal(value.Value, &entry.Value) != nil {
		return errors.New("invalid localStorage entry")
	}
	entry.rawName = append(json.RawMessage(nil), value.Name...)
	entry.rawValue = append(json.RawMessage(nil), value.Value...)
	entry.originalName, entry.originalValue = entry.Name, entry.Value
	return nil
}
func (entry StorageEntry) nameJSON() json.RawMessage {
	if entry.rawName != nil && entry.Name == entry.originalName {
		return entry.rawName
	}
	raw, _ := json.Marshal(entry.Name)
	return raw
}
func (entry StorageEntry) valueJSON() json.RawMessage {
	if entry.rawValue != nil && entry.Value == entry.originalValue {
		return entry.rawValue
	}
	raw, _ := json.Marshal(entry.Value)
	return raw
}
func (entry StorageEntry) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		Name  json.RawMessage `json:"name"`
		Value json.RawMessage `json:"value"`
	}{entry.nameJSON(), entry.valueJSON()})
}
func (entry StorageEntry) nameKey() string { key, _ := storageStringKey(entry.nameJSON()); return key }
