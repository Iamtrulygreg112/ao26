"use client";

import { useSession } from "@/lib/useSession";
import { SendDataProvider } from "@/lib/sendData";
import BotStatus from "@/components/BotStatus";

/**
 * Scheduled sends, open to every PIN session (no Google sign-in). Messages
 * still go out from the bot's own account; the Firestore rules validate shape.
 */
export default function SendLayout({ children }: { children: React.ReactNode }) {
  const { session } = useSession();
  if (!session) return null;

  return (
    <SendDataProvider>
      <div className="space-y-6">
        <div className="space-y-3">
          <h1 className="text-2xl font-semibold tracking-tight">Send</h1>
          <BotStatus detailed />
        </div>
        {children}
      </div>
    </SendDataProvider>
  );
}
