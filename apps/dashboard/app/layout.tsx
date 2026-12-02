import "./styles.css";
import type { ReactNode } from "react";
export const metadata = {
  title: "EventRelay · Delivery console",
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
