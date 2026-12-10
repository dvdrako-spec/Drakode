// 1.9: portapapeles. Se usa el de Windows (Rust, con reintentos) y, si no se
// puede, el del navegador. En la 1.8 copiar y pegar fallaba a ratos porque el
// del navegador falla sin avisar cuando el documento no tiene el foco o el
// portapapeles está ocupado por otro programa.
import { invoke } from "@tauri-apps/api/core";
import { noteError } from "./ui";

export async function writeClip(text: string): Promise<boolean> {
  try {
    await invoke("clip_write", { text });
    return true;
  } catch (e) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      noteError(`Portapapeles (copiar): ${String((e as any)?.message || e)}`);
      return false;
    }
  }
}

export async function readClip(): Promise<string | null> {
  try {
    return await invoke<string>("clip_read");
  } catch (e) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      noteError(`Portapapeles (pegar): ${String((e as any)?.message || e)}`);
      return null;
    }
  }
}
