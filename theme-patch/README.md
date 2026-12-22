# Theme patch: send intake answers to the portal, keep only `intake_id` in the cart

**Not applied.** Upload it after the portal is deployed and reachable at the portal URL.

| | |
|---|---|
| Store | `gpiyp9-9t.myshopify.com` (unearthed-wellness.com) |
| Theme | `Horizon`, role MAIN, `gid://shopify/OnlineStoreTheme/189922017450` |
| Asset key | `sections/uw-intake.liquid` (used by `templates/page.intake.json`, which renders `/pages/intake`; form class `uw-intake__form`) |
| Live checksum (MD5) when read | `ac571fe5a0b55d5f6023a8c867ac45ce` (updated 2026-12-09T21:49:13Z) = `original/sections/uw-intake.liquid` |
| Patched file | `patched/sections/uw-intake.liquid` (MD5 `394c7c4ebdfb9807ce321514a99a5e65`) |

## What changes

Before: on the final screen `toCart()` wrote every answer into **cart attributes**
(`Intake status`, `Intake product`, `Intake - <question>` …) through `/cart/update.js`. Those become order note
attributes, so health answers ended up in Shopify orders, order emails and exports.

After: `toCart()`

1. POSTs `{productHandle, variantId, answers, labels, contact}` to `<portal_url>/api/intake`
   (answers keyed by question id; `labels` carries the question wording; `contact` is the logged-in customer's
   email/name/phone if any). The portal stores it encrypted (AES-256-GCM) and returns `{intakeId}`.
2. Clears the cart and adds the product, as before.
3. Reads `/cart.js` and sets **every existing cart attribute to `""`** (which deletes it; this removes answers left
   in carts by the old version) and sets `intake_id` = the returned id. Nothing else goes into the cart.
4. If the portal can't be reached, the button shows "Something went wrong. Please refresh and try again." and
   checkout is not prepared (no order without a stored questionnaire).

A new section setting `portal_url` (default `https://unearthed-portal.fly.dev`) lets the theme editor point at
another portal URL without a code change. The client-side stop/flag logic and the on-page summary are unchanged;
the provider-review flags are now computed by the portal instead of being written to the cart.

The portal must allow the store origins in `ALLOWED_ORIGINS` (default: `https://unearthed-wellness.com`,
`https://www.unearthed-wellness.com`, `https://gpiyp9-9t.myshopify.com`).

## How to apply (parent)

1. Re-read the live file and confirm its MD5 is still `ac571fe5a0b55d5f6023a8c867ac45ce`. If not, re-apply the diff
   below to the current file instead of uploading `patched/` wholesale.
2. Upload `patched/sections/uw-intake.liquid`:

```graphql
mutation($themeId: ID!, $files: [OnlineStoreThemeFilesUpsertFileInput!]!) {
  themeFilesUpsert(themeId: $themeId, files: $files) {
    upsertedThemeFiles { filename } userErrors { filename code message }
  }
}
```

with `{"themeId": "gid://shopify/OnlineStoreTheme/189922017450", "files": [{"filename": "sections/uw-intake.liquid", "body": {"type": "TEXT", "value": "<file contents>"}}]}`.

3. Test: complete `/pages/intake?product=bpc-157`, then check `/cart.js` shows only `{"intake_id": "in_…"}` in
   `attributes`, and the portal received the intake (it appears on the order's review page after checkout).

## Exact diff

```diff
--- a/sections/uw-intake.liquid
+++ b/sections/uw-intake.liquid
@@ -79,14 +79,24 @@
     if(kind!=='stop') toCart(kind,list);
   }
   function toCart(kind,list){
+    // Health answers go to the Unearthed review portal (encrypted at rest); the cart only carries the opaque intake_id.
+    var PORTAL={{ section.settings.portal_url | default: 'https://unearthed-portal.fly.dev' | json }};
+    var CONTACT={%- if customer -%}{"email":{{ customer.email | json }},"name":{{ customer.name | json }},"phone":{{ customer.phone | json }}}{%- else -%}{}{%- endif -%};
     var P=new URLSearchParams(location.search), h=P.get('product')||D.consult_handle, vid=P.get('variant');
-    var attrs={'Intake status': kind==='review'?'NEEDS PROVIDER REVIEW: '+list.join('; '):'Complete','Intake product': h};
-    visible().forEach(function(st){st.q.forEach(function(q){var v=A[q.id]; if(empty(v)) return; attrs['Intake - '+q.label.slice(0,90)]=Array.isArray(v)?v.join(', '):(v===true?'Yes':String(v));});});
-    if(A.bmi) attrs['Intake - BMI (calculated)']=String(A.bmi);
+    var answers={}, labels={}, variant, intakeId;
+    visible().forEach(function(st){st.q.forEach(function(q){var v=A[q.id]; if(empty(v)) return; answers[q.id]=v; labels[q.id]=q.label;});});
+    if(A.bmi) answers.bmi=A.bmi;
     var btn=res.querySelector('[data-uw-checkout]'); btn.disabled=true; btn.textContent='Preparing your request…';
     (vid?Promise.resolve(vid):fetch('/products/'+h+'.js').then(function(r){return r.json()}).then(function(p){return p.variants[0].id}))
-    .then(function(v){return fetch('/cart/clear.js',{method:'POST'}).then(function(){return fetch('/cart/add.js',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({items:[{id:+v,quantity:1}]})})})})
-    .then(function(r){if(!r.ok) throw 0; return fetch('/cart/update.js',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({attributes:attrs})})})
+    .then(function(v){variant=String(v); return fetch(PORTAL.replace(/\/$/,'')+'/api/intake',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({productHandle:h,variantId:variant,answers:answers,labels:labels,contact:CONTACT})})})
+    .then(function(r){if(!r.ok) throw 0; return r.json()})
+    .then(function(j){intakeId=j.intakeId; if(!intakeId) throw 0; return fetch('/cart/clear.js',{method:'POST'})})
+    .then(function(){return fetch('/cart/add.js',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({items:[{id:+variant,quantity:1}]})})})
+    .then(function(r){if(!r.ok) throw 0; return fetch('/cart.js').then(function(c){return c.json()})})
+    .then(function(cart){
+      // Blank every other cart attribute (an empty value removes it), so answers saved by the old intake never reach the order.
+      var attrs={}; Object.keys(cart.attributes||{}).forEach(function(k){attrs[k]=''}); attrs.intake_id=intakeId;
+      return fetch('/cart/update.js',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({attributes:attrs})})})
     .then(function(r){if(!r.ok) throw 0; btn.disabled=false; btn.textContent='Continue to request';})
     .catch(function(){btn.textContent='Something went wrong. Please refresh and try again.'});
   }
@@ -97,6 +107,7 @@
 {"name":"UW intake","settings":[
  {"type":"text","id":"eyebrow","label":"Eyebrow","default":"Medical intake"},
  {"type":"text","id":"heading","label":"Heading","default":"Start your consultation"},
- {"type":"richtext","id":"review_banner","label":"Banner"}],
+ {"type":"richtext","id":"review_banner","label":"Banner"},
+ {"type":"text","id":"portal_url","label":"Review portal URL","default":"https://unearthed-portal.fly.dev","info":"Intake answers are sent here; only the intake id is stored in the cart."}],
  "presets":[{"name":"UW intake"}]}
 {% endschema %}
```

## Suggested copy: pay after provider approval (not applied)

With `PAYMENT_MODE=zelle` the customer pays only after approval, by Zelle. The intake's final screen already says
"no charge today"; these replacements make the rest of the flow explicit. They are suggestions only: neither
`patched/` nor the live theme was changed for them. If you adopt them, edit the `msg` object in `finish()` (the
`review:` and `ok:` entries, line 71–72 of `patched/sections/uw-intake.liquid`), keep the `\'` escapes, and record the
new MD5 above.

- `ok` (no answers flagged):
  - Title: `Thank you — your intake is complete`
  - Text: `Last step: confirm your details on the next page. Nothing is charged today. A licensed provider will review your answers, usually within 1 to 2 business days. If your order is approved, we\'ll email you the amount due and how to pay by Zelle; your order ships once your payment is confirmed.`
- `review` (answers flagged for a closer look):
  - Title: `Thank you — a provider will review your answers`
  - Text: `A few of your answers need a closer look by a licensed provider before any treatment is approved. Confirm your details on the next page. Nothing is charged today: if your order is approved, we\'ll email you how to pay by Zelle, and your order ships once your payment is confirmed. The provider may contact you with follow-up questions.`
- Button (`Continue to request`, unchanged): already avoids "pay" / "buy".
- Optional `review_banner` (section setting, theme editor, no code change): `How it works: complete this short
  questionnaire → confirm your details (no payment today) → a licensed provider reviews your answers → if approved,
  pay by Zelle within 5 days → your order ships.`

At checkout the customer chooses the manual payment method "Zelle (pay after provider approval)"; its checkout and
order-status text is in the main README ("What remains for the store", step 1).
