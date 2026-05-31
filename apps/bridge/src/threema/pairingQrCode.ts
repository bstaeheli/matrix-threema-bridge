import QRCode from "qrcode";

export interface PairingQrCode {
  readonly payload: string;
  readonly svg: string;
  readonly terminal: string;
}

export async function createPairingQrCode(payload: string): Promise<PairingQrCode> {
  const [terminal, svg] = await Promise.all([
    QRCode.toString(payload, {
      errorCorrectionLevel: "M",
      small: true,
      type: "terminal"
    }),
    QRCode.toString(payload, {
      errorCorrectionLevel: "M",
      margin: 2,
      type: "svg",
      width: 512
    })
  ]);

  return { payload, svg, terminal };
}
