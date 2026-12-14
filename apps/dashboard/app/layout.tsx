import "@fontsource-variable/ibm-plex-sans/wght.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "./styles.css";
import type { ReactNode } from "react";
export const metadata = {
  title: "EventRelay · Self-hosted webhook delivery",
  description:
    "Inspect webhook deliveries, manage subscriptions and run controlled receiver failures.",
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
