import { Capacitor } from '@capacitor/core';
import type { jsPDF } from 'jspdf';

/** True when running inside the installed Android app (not in a normal browser / PWA). */
export const isNativeApp = (): boolean => {
  try { return Capacitor.isNativePlatform(); } catch { return false; }
};

/**
 * Saves a PDF. Browsers download it directly; inside the Android app (a WebView cannot
 * download blobs) it is written to the app cache and the system share sheet opens so the
 * user can save it to Files / Drive or send it on WhatsApp.
 */
export async function savePdf(doc: jsPDF, filename: string): Promise<void> {
  const safeName = filename.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!isNativeApp()) {
    doc.save(safeName);
    return;
  }
  const [{ Filesystem, Directory }, { Share }] = await Promise.all([
    import('@capacitor/filesystem'),
    import('@capacitor/share')
  ]);
  const base64 = doc.output('datauristring').split(',')[1];
  const written = await Filesystem.writeFile({ path: safeName, data: base64, directory: Directory.Cache });
  await Share.share({ title: safeName, url: written.uri, dialogTitle: 'Save or share your receipt' });
}
