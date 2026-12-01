import { setRateLimitScopeForTests } from "@folio/upstreams/testing";
import "./_kit/database";

// What a deployment supplies through its environment. Every value is fake; the key is a fixed 32
// bytes so tests can assert secret fields are sealed and public ones are not.
process.env.BETTER_AUTH_URL = "http://localhost:3000";
process.env.BETTER_AUTH_SECRET = "test-only-better-auth-secret-0123456789abcdef";
process.env.SECRETS_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

// The tests run the app's real wiring and `runPromise` sits inside the code under test, so there is no
// place to provide a service: set the process-wide default tier instead. Waiting on the gate would
// stretch the suite from 1s to tens of seconds (the keyless tier is 10 requests/minute).
setRateLimitScopeForTests("none");
