// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

import { invoke } from "@tauri-apps/api/core";

import type { AuthSession } from "./authSession";
import {
  readHostedVisionResponse,
  type HostedVisionReply,
} from "./hostedVisionProvider";
import { planColdStartWaits } from "./coldStart";
import type { HostedTranscriptionReply } from "./voiceTranscription";

/**
 * The one way this app talks to its own service.
 *
 * Every call goes out through Rust rather than from the window, so the window's
 * ban on remote origins stays absolute, and the access token is attached down
 * there rather than being handed to JavaScript to attach.
 *
 * A request is never sent without a token. Sending one anonymously would get a
 * 401 back, which is a slower way of finding out what is already known here,
 * and it would put a screenshot on the wire for a call that cannot succeed.
 */

export type ApiReply = { status: number; body: Record<string, unknown> };

/** What the service says this account is entitled to. */
export type AccountState = {
  email: string | null;
  tier: "free" | "pro";
  status: string;
  currentPeriodEnd: string | null;
  /** Whether paid features may run. The server decides this, not the client. */
  entitled: boolean;
  /** Whether there is a Stripe customer to manage, so "Manage plan" can work. */
  hasBillingAccount: boolean;
};

export type TokiApiClient = {
  configured: boolean;
  vision(body: {
    prompt: string;
    imageBase64: string;
    imageFormat: "png" | "jpeg";
    outputSchema?: unknown;
  }): Promise<HostedVisionReply>;
  /** Speech to text, through the same signed-in service as vision. */
  transcription(body: {
    audioBase64: string;
    format: string;
  }): Promise<HostedTranscriptionReply>;
  /** Reads the plan. Null while signed out or unreachable. */
  account(): Promise<AccountState | null>;
  /** Returns the Stripe page to open in the browser, or an error. */
  startCheckout(): Promise<{ url: string } | { error: string }>;
  manageSubscription(): Promise<{ url: string } | { error: string }>;
};



const signedOutReply: HostedVisionReply = {
  kind: "signed_out",
  error: "Sign in to use live guidance.",
};

export function createTokiApiClient({
  endpoint,
  session,
  onColdStart,
  send = (path, accessToken, body) =>
    invoke<ApiReply>("toki_api_request", {
      endpoint,
      path,
      accessToken,
      body,
    }),
}: {
  endpoint: string | undefined;
  session: AuthSession | null;
  /**
   * Called once when a request meets a sleeping service, before the waiting
   * starts. The overlay uses it to say what the pause is.
   */
  onColdStart?: () => void;
  send?: (
    path: string,
    accessToken: string,
    body: Record<string, unknown>,
  ) => Promise<ApiReply>;
}): TokiApiClient {
  const configured = Boolean(endpoint?.trim()) && session != null;

  async function call(
    path: string,
    body: Record<string, unknown>,
  ): Promise<ApiReply | null> {
    // `accessToken` refreshes an expiring token before returning it, and
    // returns null once the session is genuinely over.
    const token = await session?.accessToken();
    if (token == null) {
      return null;
    }

    const reply = await send(path, token, body);

    /*
     * Wait out a host that is still waking up.
     *
     * The service sleeps when idle and its host answers 502 or 503 instantly
     * while nothing is listening. This used to wait four seconds and try once,
     * which covers almost none of a real cold start -- so the retry written to
     * survive one failed on exactly the request it existed for, and somebody
     * was told guidance was unavailable while their own service was starting.
     *
     * Nothing else is retried: a 4xx is an answer, and repeating a request
     * that costs money is not a fix for anything.
     */
    if (reply.status !== 502 && reply.status !== 503) {
      return reply;
    }

    // Said once, before the first wait, so the overlay can explain the pause
    // instead of looking hung.
    onColdStart?.();

    let latest = reply;

    for (const wait of planColdStartWaits()) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      latest = await send(path, token, body);

      if (latest.status !== 502 && latest.status !== 503) {
        return latest;
      }
    }

    return latest;
  }

  return {
    configured,

    async vision(body) {
      if (!configured) {
        return {
          kind: "error",
          error: "This build has no guidance service configured.",
        };
      }

      try {
        const reply = await call("/vision", body);
        return reply == null
          ? signedOutReply
          : readHostedVisionResponse(reply.status, reply.body);
      } catch (error) {
        return {
          kind: "error",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async transcription(body) {
      if (!configured) {
        return {
          kind: "error",
          error: "This build has no service configured for speech.",
        };
      }

      try {
        const reply = await call("/transcription", body);

        if (reply == null) {
          return { kind: "signed_out", error: "Sign in to use voice." };
        }

        if (reply.status === 200 && typeof reply.body.text === "string") {
          // A fixture deployment answers with a correctly shaped placeholder.
          // Words the person never said must not be routed as a command.
          if (reply.body.provider === "toki-api-fixture") {
            return {
              kind: "error",
              error:
                "The Toki service is not fully set up yet, so voice cannot be transcribed.",
            };
          }

          return { kind: "ready", text: reply.body.text };
        }

        if (reply.status === 401) {
          return { kind: "signed_out", error: "Sign in to use voice." };
        }

        return {
          kind: "error",
          error:
            typeof reply.body.error === "string"
              ? reply.body.error
              : "Speech could not be transcribed.",
        };
      } catch (error) {
        return {
          kind: "error",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async account() {
      if (!configured) {
        return null;
      }

      try {
        const reply = await call("/account", {});
        if (reply == null || reply.status !== 200) {
          return null;
        }

        const body = reply.body;
        return {
          email: typeof body.email === "string" ? body.email : null,
          tier: body.tier === "pro" ? "pro" : "free",
          status: typeof body.status === "string" ? body.status : "unknown",
          currentPeriodEnd:
            typeof body.currentPeriodEnd === "string" ? body.currentPeriodEnd : null,
          // Absent or malformed means not entitled. A parsing accident must
          // never hand out paid access.
          entitled: body.entitled === true,
          hasBillingAccount: body.hasBillingAccount === true,
        } satisfies AccountState;
      } catch {
        return null;
      }
    },

    async startCheckout() {
      return billingCall("/billing/checkout");
    },

    async manageSubscription() {
      return billingCall("/billing/portal");
    },
  };

  async function billingCall(path: string): Promise<{ url: string } | { error: string }> {
    if (!configured) {
      return { error: "This build has no billing service configured." };
    }

    try {
      const reply = await call(path, {});

      if (reply == null) {
        return { error: "Sign in before changing your plan." };
      }

      if (reply.status === 200 && typeof reply.body.url === "string") {
        return { url: reply.body.url };
      }

      return {
        error:
          typeof reply.body.error === "string"
            ? reply.body.error
            : `The billing service replied with ${reply.status}.`,
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
}
