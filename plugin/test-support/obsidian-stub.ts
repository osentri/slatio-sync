/**
 * Runtime stand-in for the obsidian package, which has no runtime entry for Vitest. Only the names the plugin
 * imports as values exist here; tests that need a value set it on the object they build.
 */
export const Platform = { isMobile: false, isPhone: false, isMacOS: true, isIosApp: false, isAndroidApp: false };
export class Plugin {
  constructor(public app: unknown, public manifest: unknown) {}
  registerInterval(id: number) { return id; }
  registerDomEvent() {}
  register() {}
  registerEvent() {}
  addCommand() {}
  addSettingTab() {}
  addRibbonIcon() { return {}; }
  addStatusBarItem() { return {}; }
  registerObsidianProtocolHandler() {}
}
export class PluginSettingTab {}
export class Modal {}
export class Setting {}
export class Notice {}
export class TFile {}
export class TFolder {}
export class TextFileView {}
export class FileView {}
export class ButtonComponent {}
export class ToggleComponent {}
export function setIcon(): void {}
export const apiVersion = '1';
export async function requestUrl(): Promise<unknown> { return {}; }
