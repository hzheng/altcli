import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { DEFAULT_THEME, resolveTheme, THEME_BOOT_SCRIPT, themeStylesheet } from "../client/themes";
import "./globals.css";
import "@xterm/xterm/css/xterm.css";
export const metadata: Metadata = { title: "AltCLI | Agent Console", description: "Agents alternating on the CLI: a self-hosted control center for AI coding agents.", robots: { index: false, follow: false } };
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: resolveTheme(DEFAULT_THEME).colors.bg };
export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en" suppressHydrationWarning>
    <head>
      <style id="altcli-themes">{themeStylesheet()}</style>
      <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
    </head>
    <body>{children}</body>
  </html>;
}
