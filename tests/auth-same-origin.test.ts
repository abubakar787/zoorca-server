import { test } from "node:test";
import assert from "node:assert/strict";
import { authBrowserOrigin, sandboxPaymentsAllowed, sslReturnAllowed } from "../src/config/hosted-demo.js";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { jwt } from "better-auth/plugins";
import { createLocalJWKSet, jwtVerify } from "jose";

const api="https://api.example.invalid", site="https://shop.example.invalid";
const config={NODE_ENV:"production", DB_NAME:"zoorca_demo", ZOORCA_HOSTED_DEMO:"true", ZOORCA_AUTH_SAME_ORIGIN:"true", BETTER_AUTH_URL:api, CLIENT_URL:site, ZOORCA_HOSTED_SANDBOX_PAYMENTS:"true"};
test("browser auth base changes only in explicit HTTPS demo; payment and API origins stay separate",()=>{
 assert.equal(authBrowserOrigin(config),site);
 assert.equal(authBrowserOrigin({...config,ZOORCA_AUTH_SAME_ORIGIN:"false"}),api);
 assert.throws(()=>authBrowserOrigin({...config,DB_NAME:"zoorca_prod"}));
 assert.throws(()=>authBrowserOrigin({...config,CLIENT_URL:"http://localhost:3000"}));
 assert.throws(()=>authBrowserOrigin({...config,CLIENT_URL:api}));
 assert(sandboxPaymentsAllowed(config));
 assert(sslReturnAllowed(api+"/api/v1/payments/sslcommerz/result",config));
 assert(!sslReturnAllowed(site+"/api/v1/payments/sslcommerz/result",config));
});

test("Actual Better Auth issues cookie session, API-issuer JWT and storefront Google callback", async()=>{
 const records: Record<string,any[]>={user:[],account:[],session:[],verification:[],jwks:[]};
 const auth=betterAuth({
  baseURL:authBrowserOrigin(config),
  secret:"synthetic-proxy-test-secret-at-least-32-characters",
  database:memoryAdapter(records),
  trustedOrigins:[site],
  emailAndPassword:{enabled:true,minPasswordLength:8},
  socialProviders:{google:{clientId:"synthetic.apps.googleusercontent.com",clientSecret:"synthetic-google-test-secret"}},
  plugins:[jwt({jwt:{issuer:api,audience:"zoorca-api",expirationTime:"15m",definePayload:({session})=>({sid:session.id})},disableSettingJwtHeader:true})],
  rateLimit:{enabled:false}, // isolated memory adapter tests only
 });
 const call=async(path:string, body?:Record<string,unknown>, cookie?:string)=>auth.handler(new Request(api+"/api/auth/"+path,{
  method:body===undefined?"GET":"POST",
  headers:{Origin:site,...(body===undefined?{}:{"Content-Type":"application/json"}),...(cookie?{Cookie:cookie}:{})},
  ...(body===undefined?{}:{body:JSON.stringify(body)}),
 }));
 const signed=await call("sign-up/email",{name:"Test buyer",email:"buyer@example.invalid",password:"SyntheticTestPass123"});
 assert.equal(signed.status,200);
 const cookies=signed.headers.getSetCookie();
 const tok=cookies.find(c=>c.startsWith("__Secure-better-auth.session_token="));
 assert(tok);assert.match(tok,/HttpOnly/i);assert.match(tok,/Secure/i);assert(!/;\s*Domain=/i.test(tok));
 const tokenResp=await call("token",undefined,tok.split(";")[0]);
 assert.equal(tokenResp.status,200);
 const token=(await tokenResp.json()).token as string;
 const keys=await auth.api.getJwks();
 const {payload}=await jwtVerify(token,createLocalJWKSet(keys),{issuer:api,audience:"zoorca-api",algorithms:["EdDSA"]});
 assert(typeof payload.sid==="string");
 const google=await call("sign-in/social",{provider:"google",callbackURL:site+"/account",errorCallbackURL:site+"/login?oauth=error",disableRedirect:true});
 assert.equal(google.status,200);
 const location=new URL((await google.json()).url);
 assert.equal(location.origin,"https://accounts.google.com");
 assert.equal(location.searchParams.get("redirect_uri"),site+"/api/auth/callback/google");
 assert(google.headers.getSetCookie().some(c=>c.startsWith("__Secure-better-auth.state=")||c.startsWith("__Secure-better-auth.oauth_state=")));
 // Missing cookie remains an auth failure; never disable state verification.
 const callback=await call("callback/google?code=synthetic&state="+encodeURIComponent(location.searchParams.get("state")??""));
 assert(callback.status>=300&&callback.status<400);
 assert.match(callback.headers.get("location")??"",/state_mismatch|state_not_found|state_invalid/);
});
