package main

import (
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/google/go-tpm/tpm2"
	"github.com/google/go-tpm/tpm2/transport"
	"github.com/google/go-tpm/tpm2/transport/tcp"
)

const (
	dataIndexHandle    tpm2.TPMHandle = 0x01C0FF03
	counterIndexHandle tpm2.TPMHandle = 0x01C0FF04
	dataSize                           = 136
	tpmSessionsTag          uint16     = 0x8002
)

type sender interface {
	Send([]byte) ([]byte, error)
}

type observedTransport struct {
	inner sender

	nvWriteCommands     int
	nvReadCommands      int
	nvIncrementCommands int
	nvWriteHMACSessions int
	nvReadHMACSessions  int
	nvIncrHMACSessions  int
	passwordSessions    int
	flushContextCount   int

	tamperNextNVRead      bool
	tamperedResponseCount int
}

func (o *observedTransport) Send(command []byte) ([]byte, error) {
	if len(command) < 10 {
		return nil, errors.New("TPM command header is truncated")
	}
	commandCode := binary.BigEndian.Uint32(command[6:10])

	switch commandCode {
	case uint32(tpm2.TPMCCNVWrite):
		o.nvWriteCommands++
		o.observeAuthorization(command, &o.nvWriteHMACSessions)
	case uint32(tpm2.TPMCCNVRead):
		o.nvReadCommands++
		o.observeAuthorization(command, &o.nvReadHMACSessions)
	case uint32(tpm2.TPMCCNVIncrement):
		o.nvIncrementCommands++
		o.observeAuthorization(command, &o.nvIncrHMACSessions)
	case uint32(tpm2.TPMCCFlushContext):
		o.flushContextCount++
	}

	response, err := o.inner.Send(command)
	if err != nil {
		return nil, err
	}
	if commandCode == uint32(tpm2.TPMCCNVRead) && o.tamperNextNVRead {
		o.tamperNextNVRead = false
		if len(response) == 0 {
			return nil, errors.New("simulator returned an empty NV_Read response")
		}
		response = append([]byte(nil), response...)
		response[len(response)-1] ^= 0x01
		o.tamperedResponseCount++
	}
	return response, nil
}

func (o *observedTransport) observeAuthorization(command []byte, hmacCounter *int) {
	// NV_Read/Write/Increment use two handles. The authorization area follows
	// the 10-byte TPM header, 8-byte handle area and 4-byte auth-size field.
	if len(command) < 26 || binary.BigEndian.Uint16(command[:2]) != tpmSessionsTag {
		return
	}
	sessionHandle := binary.BigEndian.Uint32(command[22:26])
	switch {
	case sessionHandle&0xFF000000 == 0x02000000:
		(*hmacCounter)++
	case sessionHandle == uint32(tpm2.TPMRSPW):
		o.passwordSessions++
	}
}

type evidence struct {
	Library                   string   `json:"library"`
	LibraryCommit             string   `json:"libraryCommit"`
	GoVersion                 string   `json:"goVersion"`
	SoftwareTPMOnly           bool     `json:"softwareTpmOnly"`
	WindowTBSContextOpened    bool     `json:"windowTbsContextOpened"`
	HardwareTPMAccess         bool     `json:"hardwareTpmAccess"`
	IndexAuthOnly             bool     `json:"indexAuthOnly"`
	OwnerReadWriteDisabled    bool     `json:"ownerReadWriteDisabled"`
	WrongIndexAuthRejected    bool     `json:"wrongIndexAuthRejected"`
	NVWriteCommands           int      `json:"nvWriteCommands"`
	NVReadCommands            int      `json:"nvReadCommands"`
	NVIncrementCommands       int      `json:"nvIncrementCommands"`
	NVWriteHMACSessions       int      `json:"nvWriteHmacSessionCount"`
	NVReadHMACSessions        int      `json:"nvReadHmacSessionCount"`
	NVIncrementHMACSessions   int      `json:"nvIncrementHmacSessionCount"`
	PasswordSessions          int      `json:"passwordSessionCount"`
	FlushContextCommands      int      `json:"flushContextCommands"`
	DataPayloadBytes          int      `json:"dataPayloadBytes"`
	DataRoundTripExact        bool     `json:"dataRoundTripExact"`
	CounterTransition         []uint64 `json:"counterTransition"`
	TamperedResponseCount     int      `json:"tamperedResponseCount"`
	TamperedResponseRejected  bool     `json:"tamperedResponseHmacRejected"`
	TamperedResponseError     string   `json:"tamperedResponseError,omitempty"`
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "FAIL:", err)
		os.Exit(1)
	}
}

func run() error {
	raw, err := tcp.Open(tcp.Config{
		CommandAddress:  "127.0.0.1:2321",
		PlatformAddress: "127.0.0.1:2322",
	})
	if err != nil {
		return fmt.Errorf("open disposable simulator TCP transport: %w", err)
	}
	defer raw.Close()

	observed := &observedTransport{inner: raw}

	dataAuth := make([]byte, 32)
	counterAuth := make([]byte, 32)
	if _, err := rand.Read(dataAuth); err != nil {
		return fmt.Errorf("create ephemeral data-index auth value: %w", err)
	}
	if _, err := rand.Read(counterAuth); err != nil {
		return fmt.Errorf("create ephemeral counter-index auth value: %w", err)
	}

	if err := defineNV(observed, dataIndexHandle, dataAuth, tpm2.TPMNTOrdinary, dataSize); err != nil {
		return fmt.Errorf("define disposable data index: %w", err)
	}
	dataPublic, err := readNVPublic(observed, dataIndexHandle)
	if err != nil {
		return err
	}
	if !dataPublic.Attributes.AuthRead || !dataPublic.Attributes.AuthWrite ||
		dataPublic.Attributes.OwnerRead || dataPublic.Attributes.OwnerWrite ||
		dataPublic.DataSize != dataSize || dataPublic.Attributes.NT != tpm2.TPMNTOrdinary {
		return errors.New("data NV index does not have the required auth-only public attributes")
	}
	dataName, err := readNVName(observed, dataIndexHandle)
	if err != nil {
		return err
	}

	wrongAuth := append([]byte(nil), dataAuth...)
	wrongAuth[0] ^= 0x80
	if err := writeNV(observed, dataIndexHandle, dataName, wrongAuth, []byte("this write must fail")); err == nil {
		return errors.New("incorrect NV-index authorization was accepted")
	} else if !errors.Is(err, tpm2.TPMRCAuthFail) && !errors.Is(err, tpm2.TPMRCBadAuth) {
		return fmt.Errorf("wrong NV-index authorization was rejected with an unexpected error code: %w", err)
	}

	payload := make([]byte, dataSize)
	for i := range payload {
		payload[i] = byte((i * 13) ^ 0xA5)
	}
	if err := writeNV(observed, dataIndexHandle, dataName, dataAuth, payload); err != nil {
		return fmt.Errorf("first HMAC-authenticated NV_Write: %w", err)
	}
	dataName, err = readNVName(observed, dataIndexHandle)
	if err != nil {
		return err
	}
	if err := writeNV(observed, dataIndexHandle, dataName, dataAuth, payload); err != nil {
		return fmt.Errorf("second HMAC-authenticated NV_Write: %w", err)
	}
	dataName, err = readNVName(observed, dataIndexHandle)
	if err != nil {
		return err
	}
	readBack, err := readNV(observed, dataIndexHandle, dataName, dataAuth, dataSize)
	if err != nil {
		return fmt.Errorf("HMAC-authenticated NV_Read: %w", err)
	}
	if !bytes.Equal(payload, readBack) {
		return errors.New("136-byte data NV roundtrip did not match exactly")
	}

	if err := defineNV(observed, counterIndexHandle, counterAuth, tpm2.TPMNTCounter, 8); err != nil {
		return fmt.Errorf("define disposable counter index: %w", err)
	}
	counterPublic, err := readNVPublic(observed, counterIndexHandle)
	if err != nil {
		return err
	}
	if !counterPublic.Attributes.AuthRead || !counterPublic.Attributes.AuthWrite ||
		counterPublic.Attributes.OwnerRead || counterPublic.Attributes.OwnerWrite ||
		counterPublic.DataSize != 8 || counterPublic.Attributes.NT != tpm2.TPMNTCounter {
		return errors.New("counter NV index does not have the required auth-only public attributes")
	}

	counterName, err := readNVName(observed, counterIndexHandle)
	if err != nil {
		return err
	}
	if err := incrementNV(observed, counterIndexHandle, counterName, counterAuth); err != nil {
		return fmt.Errorf("first HMAC-authenticated NV_Increment: %w", err)
	}
	counterName, err = readNVName(observed, counterIndexHandle)
	if err != nil {
		return err
	}
	first, err := readCounter(observed, counterIndexHandle, counterName, counterAuth)
	if err != nil {
		return err
	}
	if err := incrementNV(observed, counterIndexHandle, counterName, counterAuth); err != nil {
		return fmt.Errorf("second HMAC-authenticated NV_Increment: %w", err)
	}
	counterName, err = readNVName(observed, counterIndexHandle)
	if err != nil {
		return err
	}
	second, err := readCounter(observed, counterIndexHandle, counterName, counterAuth)
	if err != nil {
		return err
	}
	if first != 1 || second != 2 {
		return fmt.Errorf("counter transition must be 1 -> 2, got %d -> %d", first, second)
	}

	observed.tamperNextNVRead = true
	_, tamperErr := readNV(observed, dataIndexHandle, dataName, dataAuth, dataSize)
	if tamperErr == nil || !strings.Contains(strings.ToLower(tamperErr.Error()), "authorization hmac") {
		return fmt.Errorf("tampered response HMAC was not rejected by the expected validation path: %v", tamperErr)
	}
	if observed.tamperedResponseCount != 1 {
		return fmt.Errorf("expected exactly one response-HMAC tamper, got %d", observed.tamperedResponseCount)
	}
	if observed.passwordSessions != 0 {
		return fmt.Errorf("NV commands used %d password sessions", observed.passwordSessions)
	}
	if observed.nvWriteHMACSessions != observed.nvWriteCommands ||
		observed.nvReadHMACSessions != observed.nvReadCommands ||
		observed.nvIncrHMACSessions != observed.nvIncrementCommands {
		return errors.New("one or more NV commands did not use an HMAC authorization session")
	}

	result := evidence{
		Library:                  "github.com/google/go-tpm",
		LibraryCommit:            "c395998989d76dcb7ed4af1d09be587ed130fe22",
		GoVersion:                runtime.Version(),
		SoftwareTPMOnly:          true,
		WindowTBSContextOpened:   false,
		HardwareTPMAccess:        false,
		IndexAuthOnly:            true,
		OwnerReadWriteDisabled:   true,
		WrongIndexAuthRejected:   true,
		NVWriteCommands:          observed.nvWriteCommands,
		NVReadCommands:           observed.nvReadCommands,
		NVIncrementCommands:      observed.nvIncrementCommands,
		NVWriteHMACSessions:      observed.nvWriteHMACSessions,
		NVReadHMACSessions:       observed.nvReadHMACSessions,
		NVIncrementHMACSessions:  observed.nvIncrHMACSessions,
		PasswordSessions:         observed.passwordSessions,
		FlushContextCommands:     observed.flushContextCount,
		DataPayloadBytes:         len(readBack),
		DataRoundTripExact:       true,
		CounterTransition:        []uint64{first, second},
		TamperedResponseCount:    observed.tamperedResponseCount,
		TamperedResponseRejected: true,
		TamperedResponseError:    tamperErr.Error(),
	}
	output := os.Getenv("CORMIA_GO_TPM_OUTPUT")
	if output == "" {
		output = "go-tpm-hmac-simulator.json"
	}
	if err := os.MkdirAll(filepath.Dir(output), 0o755); err != nil && filepath.Dir(output) != "." {
		return fmt.Errorf("create evidence output directory: %w", err)
	}
	file, err := os.Create(output)
	if err != nil {
		return fmt.Errorf("create qualification evidence: %w", err)
	}
	defer file.Close()
	encoder := json.NewEncoder(file)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(result); err != nil {
		return fmt.Errorf("write qualification evidence: %w", err)
	}
	fmt.Printf("PASS: google/go-tpm HMAC NV auth; writes=%d reads=%d increments=%d; passwordSessions=%d; dataBytes=%d; counter=%v; tamperedResponseRejected=%t\n",
		result.NVWriteCommands, result.NVReadCommands, result.NVIncrementCommands,
		result.PasswordSessions, result.DataPayloadBytes, result.CounterTransition,
		result.TamperedResponseRejected)
	return nil
}

func defineNV(t transport.TPM, index tpm2.TPMHandle, auth []byte, indexType tpm2.TPMNT, size uint16) error {
	public := tpm2.New2B(tpm2.TPMSNVPublic{
		NVIndex: index,
		NameAlg: tpm2.TPMAlgSHA256,
		Attributes: tpm2.TPMANV{
			AuthRead:  true,
			AuthWrite: true,
			NT:        indexType,
			NoDA:      true,
		},
		DataSize: size,
	})
	_, err := (tpm2.NVDefineSpace{
		AuthHandle: tpm2.AuthHandle{
			Handle: tpm2.TPMRHOwner,
			Auth:   tpm2.HMAC(tpm2.TPMAlgSHA256, 16, tpm2.Auth([]byte{})),
		},
		Auth:       tpm2.TPM2BAuth{Buffer: auth},
		PublicInfo: public,
	}).Execute(t)
	return err
}

func readNVPublic(t transport.TPM, index tpm2.TPMHandle) (*tpm2.TPMSNVPublic, error) {
	response, err := (tpm2.NVReadPublic{NVIndex: index}).Execute(t)
	if err != nil {
		return nil, fmt.Errorf("NV_ReadPublic for %08x: %w", uint32(index), err)
	}
	public, err := response.NVPublic.Contents()
	if err != nil {
		return nil, fmt.Errorf("decode NV public area: %w", err)
	}
	return public, nil
}

func readNVName(t transport.TPM, index tpm2.TPMHandle) (tpm2.TPM2BName, error) {
	response, err := (tpm2.NVReadPublic{NVIndex: index}).Execute(t)
	if err != nil {
		return tpm2.TPM2BName{}, fmt.Errorf("NV_ReadPublic for %08x: %w", uint32(index), err)
	}
	return response.NVName, nil
}

func writeNV(t transport.TPM, index tpm2.TPMHandle, name tpm2.TPM2BName, auth, payload []byte) error {
	_, err := (tpm2.NVWrite{
		AuthHandle: tpm2.AuthHandle{
			Handle: index,
			Name:   name,
			Auth:   tpm2.HMAC(tpm2.TPMAlgSHA256, 16, tpm2.Auth(auth)),
		},
		NVIndex: tpm2.NamedHandle{Handle: index, Name: name},
		Data:    tpm2.TPM2BMaxNVBuffer{Buffer: payload},
		Offset:  0,
	}).Execute(t)
	return err
}

func readNV(t transport.TPM, index tpm2.TPMHandle, name tpm2.TPM2BName, auth []byte, size uint16) ([]byte, error) {
	response, err := (tpm2.NVRead{
		AuthHandle: tpm2.AuthHandle{
			Handle: index,
			Name:   name,
			Auth:   tpm2.HMAC(tpm2.TPMAlgSHA256, 16, tpm2.Auth(auth)),
		},
		NVIndex: tpm2.NamedHandle{Handle: index, Name: name},
		Size:    size,
		Offset:  0,
	}).Execute(t)
	if err != nil {
		return nil, err
	}
	return response.Data.Buffer, nil
}

func incrementNV(t transport.TPM, index tpm2.TPMHandle, name tpm2.TPM2BName, auth []byte) error {
	_, err := (tpm2.NVIncrement{
		AuthHandle: tpm2.AuthHandle{
			Handle: index,
			Name:   name,
			Auth:   tpm2.HMAC(tpm2.TPMAlgSHA256, 16, tpm2.Auth(auth)),
		},
		NVIndex: tpm2.NamedHandle{Handle: index, Name: name},
	}).Execute(t)
	return err
}

func readCounter(t transport.TPM, index tpm2.TPMHandle, name tpm2.TPM2BName, auth []byte) (uint64, error) {
	data, err := readNV(t, index, name, auth, 8)
	if err != nil {
		return 0, fmt.Errorf("HMAC-authenticated NV_Read counter: %w", err)
	}
	if len(data) != 8 {
		return 0, fmt.Errorf("counter returned %d bytes, expected exactly 8", len(data))
	}
	return binary.BigEndian.Uint64(data), nil
}
