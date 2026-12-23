// On-It payments. The server sets the fee and total, creates jobs only after Stripe
// confirms payment, and refunds on cancel.
// Deploy with --no-verify-jwt: the Firebase token is verified here instead.
import Stripe from "https://esm.sh/stripe@12.18.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { createRemoteJWKSet, jwtVerify } from "https://deno.land/x/jose@v5.9.6/index.ts";

const FIREBASE_PROJECT = "on-it-7f869";
const FEE_RATE = 0.15;
const MIN_CENTS = 500; // $5
const MAX_CENTS = 50000; // $500

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2022-11-15",
  httpClient: Stripe.createFetchHttpClient(),
});
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const jwks = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"),
);

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function userId(req: Request): Promise<string | null> {
  const token = req.headers.get("Authorization")?.replace("Bearer ", "") ?? "";
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: `https://securetoken.google.com/${FIREBASE_PROJECT}`,
      audience: FIREBASE_PROJECT,
      algorithms: ["RS256"],
    });
    return payload.sub ?? null;
  } catch {
    return null;
  }
}

async function finalize(paymentIntentId: string) {
  const { error } = await db.rpc("finalize_job", { p_payment_intent: paymentIntentId });
  if (error) throw new Error(error.message);
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

Deno.serve(async (req) => {
  try {
    // Stripe webhook: covers the case where the app closes right after paying.
    const signature = req.headers.get("stripe-signature");
    if (signature) {
      const event = await stripe.webhooks.constructEventAsync(
        await req.text(),
        signature,
        Deno.env.get("STRIPE_WEBHOOK_SECRET")!,
        undefined,
        Stripe.createSubtleCryptoProvider(),
      );
      if (event.type === "payment_intent.succeeded") {
        await finalize((event.data.object as { id: string }).id);
      }
      return reply({ received: true });
    }

    const uid = await userId(req);
    if (!uid) return reply({ error: "Please sign in again." }, 401);
    const body = await req.json();

    if (body.action === "create") {
      const price = Math.round(Number(body.price) * 100);
      if (!Number.isFinite(price) || price < MIN_CENTS || price > MAX_CENTS) {
        return reply({ error: "Price must be between $5 and $500." }, 400);
      }
      const category = text(body.category, 80);
      const address = text(body.address, 200);
      if (!category || !address) return reply({ error: "Job and address are required." }, 400);

      const fee = Math.round(price * FEE_RATE);
      const intent = await stripe.paymentIntents.create({
        amount: price + fee,
        currency: "usd",
        payment_method_types: ["card"],
        metadata: { uid },
      });
      const { error } = await db.from("pending_jobs").insert({
        payment_intent_id: intent.id,
        user_id: uid,
        category,
        address,
        when_text: text(body.when_text, 100),
        details: text(body.details, 1000) || null,
        price: price / 100,
        service_fee: fee / 100,
        amount: (price + fee) / 100,
      });
      if (error) throw new Error(error.message);
      return reply({ clientSecret: intent.client_secret, paymentIntentId: intent.id });
    }

    if (body.action === "confirm") {
      const intent = await stripe.paymentIntents.retrieve(String(body.paymentIntentId));
      if (intent.metadata.uid !== uid) return reply({ error: "Not your payment." }, 403);
      if (intent.status !== "succeeded") return reply({ error: "Payment not complete yet." }, 409);
      await finalize(intent.id);
      return reply({ ok: true });
    }

    if (body.action === "cancel") {
      // Claim the cancel first, in one statement, so it cannot happen twice.
      const { data: job, error } = await db.from("jobs")
        .update({ status: "cancelled" })
        .eq("id", body.jobId).eq("user_id", uid).eq("status", "active").lt("stage", 2)
        .select("id, payment_intent_id").maybeSingle();
      if (error) throw new Error(error.message);
      if (!job) return reply({ error: "This job can no longer be cancelled." }, 409);

      if (job.payment_intent_id) {
        try {
          await stripe.refunds.create(
            { payment_intent: job.payment_intent_id },
            { idempotencyKey: `refund-job-${job.id}` },
          );
        } catch (e) {
          await db.from("jobs").update({ status: "active" }).eq("id", job.id);
          throw e;
        }
      }
      return reply({ ok: true });
    }

    return reply({ error: "Unknown action." }, 400);
  } catch (e) {
    console.error(e);
    return reply({ error: "Something went wrong. Please try again." }, 400);
  }
});
