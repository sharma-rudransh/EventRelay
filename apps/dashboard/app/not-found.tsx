import { ArrowLeft } from "lucide-react";
import { Brand } from "./brand";

export default function NotFound() {
  return (
    <main className="gateway">
      <section className="entry-form">
        <Brand />
        <p className="error-code">404</p>
        <h1>Page not found</h1>
        <p>Check the address or go back to your workspace.</p>
        <a className="primary return-home" href="/">
          <ArrowLeft size={16} />
          Return to EventRelay
        </a>
      </section>
    </main>
  );
}
