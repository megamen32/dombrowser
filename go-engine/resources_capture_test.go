package engine

import (
	"context"
	"fmt"
	"net/http"
	"testing"

	"github.com/chromedp/cdproto/network"
)

func TestResourceCaptureQueueAndDecodedLimits(t *testing.T) {
	_, tab, _ := resourceHarness(t, http.NotFoundHandler())
	tab.assetCapture = newResourceCapture(tab)
	for i := 0; i < 400; i++ {
		id := network.RequestID(fmt.Sprint(i))
		tab.captureResourceEventOn(context.Background(), nil, &network.EventResponseReceived{RequestID: id, Type: network.ResourceTypeImage, Response: &network.Response{URL: fmt.Sprintf("http://media.example.com/%d.png", i), Status: 200, Headers: network.Headers{"Content-Type": "image/png"}}})
		tab.captureResourceEventOn(context.Background(), nil, &network.EventLoadingFinished{RequestID: id})
	}
	if got := len(tab.assetCapture.ready); got != maxCapturePending {
		t.Fatalf("capture queue not bounded: %d", got)
	}
	for len(tab.assetCapture.ready) > 0 {
		<-tab.assetCapture.ready
	}
	id := network.RequestID("oversize")
	tab.captureResourceEventOn(context.Background(), nil, &network.EventResponseReceived{RequestID: id, Type: network.ResourceTypeImage, Response: &network.Response{URL: "http://media.example.com/huge.png", Status: 200, Headers: network.Headers{"Content-Type": "image/png"}}})
	tab.captureResourceEventOn(context.Background(), nil, &network.EventDataReceived{RequestID: id, DataLength: maxAssetBytes + 1})
	tab.captureResourceEventOn(context.Background(), nil, &network.EventLoadingFinished{RequestID: id})
	if len(tab.assetCapture.ready) != 0 {
		t.Fatal("oversized decoded response queued")
	}
	p := resourceNetworkParams()
	if *p.MaxResourceBufferSize != maxAssetBytes || *p.MaxTotalBufferSize > 2*maxAssetBytes {
		t.Fatalf("unbounded browser capture: %+v", p)
	}
}
