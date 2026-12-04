import React, { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { StatusBadge } from '../types';

interface PublicQrVerifierProps {
  initialToken?: string;
}

export function PublicQrVerifier({ initialToken = '' }: PublicQrVerifierProps) {
  const [qrInput, setQrInput] = useState(initialToken);
  const [decodedQrText, setDecodedQrText] = useState<string | null>(null);
  const [qrResult, setQrResult] = useState<Record<string, any> | null>(null);
  const [scanningCamera, setScanningCamera] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (initialToken) {
      setQrInput(initialToken);
      void verifyInput(initialToken);
    }
  }, [initialToken]);

  useEffect(() => {
    return () => stopCamera();
  }, []);

  function stopCamera() {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    setScanningCamera(false);
  }

  async function verifyDecodedPayload(raw: string) {
    setDecodedQrText(raw);
    const trimmed = raw.trim();
    // Case 1: Human-readable PDF QR text containing ID: ... and Ver: v...
    const idMatch = trimmed.match(/ID:\s*([A-Za-z0-9_-]+)/);
    const verMatch = trimmed.match(/Ver:\s*v(\d+)/i);
    if (idMatch && verMatch) {
      const res = await fetch(
        `/api/qr/verify?candidateId=${encodeURIComponent(idMatch[1])}&cardVersion=${encodeURIComponent(verMatch[1])}`,
      ).then((r) => r.json());
      setQrResult(res as Record<string, any>);
      return;
    }
    // Case 2: Signed QR token (<payload>.<hmac>)
    if (trimmed.includes('.')) {
      setQrInput(trimmed);
      const res = await fetch(`/api/qr/verify?token=${encodeURIComponent(trimmed)}`).then((r) => r.json());
      setQrResult(res as Record<string, any>);
      return;
    }
    // Case 3: Plain Candidate ID -> check selection
    const selRes = await fetch(`/api/selections/verify/${encodeURIComponent(trimmed)}`).then((r) => r.json());
    setQrResult(selRes as Record<string, any>);
  }

  async function verifyInput(val = qrInput) {
    const trimmed = val.trim();
    if (!trimmed) {
      setQrResult({ valid: false, status: 'INVALID', reason: 'Enter a QR token, scanned text, or Candidate ID.' });
      return;
    }
    await verifyDecodedPayload(trimmed);
  }

  async function startCamera() {
    setCameraError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      setScanningCamera(true);
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play();
          rafRef.current = requestAnimationFrame(scanFrame);
        }
      }, 100);
    } catch (err) {
      setCameraError(`Camera unavailable: ${(err as Error).message}`);
      stopCamera();
    }
  }

  function scanFrame() {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !streamRef.current) return;
    if (video.readyState === video.HAVE_ENOUGH_DATA) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(img.data, img.width, img.height);
        if (code?.data) {
          stopCamera();
          void verifyDecodedPayload(code.data);
          return;
        }
      }
    }
    rafRef.current = requestAnimationFrame(scanFrame);
  }

  function handleImageUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(imageData.data, imageData.width, imageData.height);
      if (code?.data) {
        void verifyDecodedPayload(code.data);
      } else {
        setQrResult({
          valid: false,
          status: 'INVALID',
          reason: 'No QR code detected in uploaded image. Try cropping closer to the QR square.',
        });
      }
    };
    img.src = URL.createObjectURL(file);
  }

  return (
    <section className="stack">
      <div className="card">
        <h3 className="card-title">Public Admit Card QR & Selection Verifier</h3>
        <p className="card-subtitle">
          Scan a downloaded Admit Card QR using your live camera or image upload, paste a signed QR token, or verify a Candidate ID selection.
        </p>

        <div className="grid-2" style={{ marginBottom: 14 }}>
          <div className="kpi-card">
            <div className="kpi-label">Option 1: Live Camera or Image QR Scanner</div>
            <div className="btn-row" style={{ marginTop: 8 }}>
              {!scanningCamera ? (
                <button className="btn btn-primary" onClick={() => void startCamera()}>
                  Start Live Camera Scan
                </button>
              ) : (
                <button className="btn btn-danger" onClick={stopCamera}>
                  Stop Camera
                </button>
              )}
              <label className="btn" style={{ cursor: 'pointer' }}>
                Upload QR Screenshot
                <input type="file" accept="image/*" onChange={handleImageUpload} style={{ display: 'none' }} />
              </label>
            </div>
            {cameraError && <div style={{ marginTop: 8, fontSize: '0.8rem', color: 'var(--danger)' }}>{cameraError}</div>}
            {scanningCamera && (
              <div style={{ marginTop: 10 }}>
                <video ref={videoRef} style={{ width: '100%', maxHeight: 260, borderRadius: 8, background: '#000' }} muted playsInline />
                <canvas ref={canvasRef} style={{ display: 'none' }} />
              </div>
            )}
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Option 2: Paste Token, Scanned Text, or Candidate ID</div>
            <div className="field" style={{ marginTop: 8 }}>
              <input
                value={qrInput}
                onChange={(e) => setQrInput(e.target.value)}
                placeholder="Signed QR token, scanned QR payload, or CAND-001"
              />
            </div>
            <div className="btn-row" style={{ marginTop: 10 }}>
              <button className="btn btn-primary" onClick={() => void verifyInput()}>
                Verify Admit Card QR
              </button>
              <button
                className="btn"
                onClick={async () => {
                  const id = qrInput.trim();
                  if (!id) return;
                  const res = await fetch(`/api/selections/verify/${encodeURIComponent(id)}`).then((r) => r.json());
                  setQrResult(res as Record<string, any>);
                }}
              >
                Verify Selection Status
              </button>
            </div>
          </div>
        </div>

        {decodedQrText && (
          <div className="qr-box" style={{ marginBottom: 14 }}>
            <strong>Decoded QR Payload:</strong>
            <pre style={{ margin: '6px 0 0', fontSize: '0.8rem', whiteSpace: 'pre-wrap' }}>{decodedQrText}</pre>
          </div>
        )}

        {qrResult && (
          <div
            className="kpi-card"
            style={{
              borderColor: qrResult.valid || qrResult.selected ? '#86efac' : '#fca5a5',
              background: qrResult.valid || qrResult.selected ? '#f0fdf4' : '#fef2f2',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
              <StatusBadge value={qrResult.status ?? (qrResult.valid ? 'VALID' : 'INVALID')} />
              <strong>{qrResult.reason ?? (qrResult.selected ? 'Candidate Selected' : 'Not Selected / Withdrawn')}</strong>
            </div>
            {qrResult.rollNumber && (
              <div style={{ fontSize: '0.86rem', marginBottom: 8 }}>
                Roll: <strong>{qrResult.rollNumber}</strong> · Card Version: <strong>v{qrResult.cardVersion}</strong> · Centre:{' '}
                <strong>{qrResult.centreName} ({qrResult.centreId})</strong> · Shift: <strong>{qrResult.shiftId}</strong>
              </div>
            )}
            <details>
              <summary style={{ cursor: 'pointer', fontSize: '0.8rem', color: 'var(--muted)' }}>Raw Verification Response</summary>
              <pre className="json-box">{JSON.stringify(qrResult, null, 2)}</pre>
            </details>
          </div>
        )}
      </div>
    </section>
  );
}
