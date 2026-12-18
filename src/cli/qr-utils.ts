import QRCode from 'qrcode';

/**
 * Render a QR code both to the terminal (compact ASCII) and optionally to a PNG file.
 * Shared by Feishu and Weixin onboarding flows.
 */
export async function renderQrForTerminalAndFile(
  url: string,
  pngPath?: string,
): Promise<{ terminalText: string; pngPath?: string }> {
  const terminalText = await QRCode.toString(url, {
    type: 'terminal',
    small: true,
    errorCorrectionLevel: 'L',
    margin: 1,
  });
  if (pngPath) {
    await QRCode.toFile(pngPath, url, {
      width: 280,
      margin: 3,
      errorCorrectionLevel: 'L',
    });
  }
  return { terminalText, pngPath };
}
