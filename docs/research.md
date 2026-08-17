# Research: NFC tags for habit tracking

**Date:** 2026-07-27
**Question:** how far can NFC tags go as a zero-friction input method for habit tracking, what already exists, and what is worth building.

---

## 1. Summary

| Question | Answer |
|---|---|
| Can existing apps do this? | Yes — **logging** is a solved problem, today, with no code. |
| Is something worth building? | Yes, but **not because of NFC**. NFC is the easy, already-solved part. |
| Where is the actual gap? | The **adaptive reminder engine** ("remind me only if I haven't tapped yet, and only if I'm actually behind") and a multi-habit, multi-person data model. Nothing does this well. |
| Mobile app, backend, or both? | Both, in phases. Phase 1 needs no app at all. |
| Can a tap really be a single gesture? | Almost. One hard floor: the screen must be on and the device unlocked. Past that, zero extra taps are achievable on both platforms. |

---

## 2. Hardware: what an NTAG215 gives you

- **NFC Forum Type 2** chip, **504 bytes** of user memory (540 total), 7-byte UID. A URL with a token uses a small fraction of that.
- Security: a **32-bit password (PWD + PACK)** plus the `AUTH0` byte defining the first password-protected page. NXP's datasheet recommends setting `AUTH0` to page `85h` on the NTAG215 after writing the password, so the password itself is protected.
- **What it does not have:** dynamic cryptography. The written URL is static, so **anyone with a phone can read it and clone it onto a $0.10 tag**. The password protects chip read/write operations, not replay of a URL someone already read.

**Design consequence:** a tag must never carry a secret. It carries an **opaque identifier**; authentication comes from the *device* (app session token, or a secret stored in an automation), never from the sticker.

If tamper-proof tags are ever needed (commercial product, attendance, proof of authenticity), the upgrade is the **NTAG 424 DNA** with SUN/SDM: it emits a different URL on every tap carrying an AES-128 CMAC and a counter, verifiable server-side, with no app required. Same form factor, roughly 5–10x the price.

⚠️ **Physical constraint:** NFC does not work through metal. Tags on stainless steel, laptops or appliances need **on-metal (ferrite-backed) tags**. This affects where tags can be placed, so it should be tested before committing to placements.

---

## 3. The platform ceiling

This is the part most tutorials get wrong, and it determines the whole architecture.

### iOS

| Mechanism | User taps | Requirements | Viable daily? |
|---|---|---|---|
| **Background Tag Reading** | Tap tag + **tap the notification** | iPhone XS or newer, iOS 13+ | Mediocre. This is the "open link" banner. |
| **Universal Link into your own app** | Tap tag + **tap the notification** | App installed + associated domains | Same friction, but opens your app instead of Safari |
| **App Clip** | Tap tag + tap the App Clip card | App Store Connect configuration | No. Worse for daily use. |
| **Shortcuts — NFC personal automation** | **Tap tag. That's it.** | iPhone XS+, iOS 15+ with "Run Immediately" | ✅ **Yes. This is the one.** |

Verified facts:

- **It is impossible on iOS to bring an app to the foreground from an NFC tag without user interaction.** Apple confirms this in the developer forums: the system shows a notification and only delivers the tag data after the user taps it. There is no API and no workaround — it is by design, not a misconfiguration.
- Background tag reading is **unavailable** when: the device has not been unlocked since boot, a Core NFC reader session is active, Apple Pay/Wallet is in use, or the camera is in use.
- **Shortcuts identifies the automation by the chip's UID, not by the NDEF payload.** Two large implications:
  1. It works with **blank tags** — nothing needs to be written.
  2. **The same physical sticker can do different things on different phones**, which gives per-person routing for free.
- The automation requires the device **unlocked** (Face ID counts). The tag is read while the screen is active even if locked, but the shortcut does not run until unlock.
- Inside an automation, with nothing opening on screen, Shortcuts can: write to **Apple Health** (`Log Health Sample` → *Dietary Water*), perform a silent **`Get Contents of URL`** POST, open apps, or invoke App Intents exposed by installed apps.
- Known limitation: `Log Health Sample` **does not accept a variable in its "Type" field**, so one shortcut per data type is required. The specific permission must also be enabled in Settings → Shortcuts → Health.

### Android

| Mechanism | User taps | Notes |
|---|---|---|
| **Tag dispatch into your app** (`NDEF_DISCOVERED` intent filter on a URI) | **Tap tag. That's it.** | If only your app matches the URI, the OS launches it directly with no chooser. A UI-less Activity can log and finish. ✅ |
| **Generic URL → browser** | Tap tag + confirm | The default behaviour of a URL-written tag |
| **MacroDroid / Tasker / Automate** | **Tap tag. That's it.** | The trigger fires even when the automation app is not in the foreground |

- **Confirmed on hardware, 2026-08-02, and it sharpens the first row.** A Pixel 9a on Android 17 tapping a sticker that carries `http://…/t/<id>`, with our app installed and declaring the exact `NDEF_DISCOVERED` filter for that scheme, host, port and path prefix, still shows a confirmation. `NfcDispatcher` says why:

  ```
  I/NfcDispatcher: tryNdef: matched Web link - prompting user
  ```

  So "if only your app matches the URI" is not a condition an `http` URL can meet in practice: every installed browser declares `NDEF_DISCOVERED` for `http`/`https`, so the app is never the only match, and Android treats a web link from a tag as untrusted regardless. **A tag carrying only a URL costs two taps on Android.** Getting to one tap means the chip must carry something that outranks the URI match — an Android Application Record, a custom scheme, or a custom MIME type — and it means the app, not the browser, has to be the thing that logs.

  **Read that sentence narrowly, because a later draft did not.** What was measured is a tag carrying *only* a URL.

- **A URL with an Android Application Record beside it dispatches in one tap. Measured on the same Pixel 9a, 2026-08-17**, by clearing the log buffer, tapping a sticker in daily use, and reading `NfcDispatcher` back. The chip carries two records, in this order:

  | | TNF | Type | Payload |
  |---|---|---|---|
  | 1 | `1` well-known | `0x55` (`U`) | URI, prefix byte `0x03` = `http://`, then `<host>:<port>/t/<tag id>` |
  | 2 | `4` external | `android.com:pkg` | the app's `applicationId` |

  The dispatcher resolves it this way:

  ```
  checkPrefList: ... pkg=<applicationId>, activityInfo: ...TapActivity
  checkPrefList: allow:<applicationId>
  tryStartActivity: activities.size() = 1
  tryActivityOrLaunchAppStore: matched AAR to NDEF
  ```

  `activities.size() = 1` is the whole of it: the AAR narrows the candidates to one activity, so there is no chooser to show and **`matched Web link - prompting user` never appears**. The AAR outranks the URI match, which is what an AAR is for — the tag stops being a web link looking for an owner.

  So the ceiling is a property of a **URL-only** tag, not of a URL. The one-tap ideal is already in hand on Android, with the stickers already written, and the host in the URI is matched as a string by the intent filter and never resolved (see retiring-the-server §6.1).
- Android **also requires the screen on and the device unlocked** (*Secure NFC* policy, since Android 10). Same floor as iOS.
- Android is meaningfully **more capable** here: a first-party app can deliver the instant tap with no user configuration at all. On iOS the equivalent only exists through Shortcuts, which each user must set up by hand.
- Real risk: aggressive battery management on Xiaomi, Samsung, Huawei, OnePlus and OPPO kills background processes regardless of whitelisting. This affects MacroDroid, Tasker and any in-app scheduler — **which argues for server-side push as the primary reminder channel.**

### Operational conclusion

> The ideal tap **does exist**, but only via Shortcuts (iOS) or an intent-filtered app (Android). Never via a plain URL written to the tag — that path always shows the confirmation popup, on both platforms.

### What the two platforms can actually promise

Decided 2026-08-02, after confirming the Android behaviour on hardware and reading Apple's own limits. **Both platforms are supported, and the difference is documented rather than hidden** — a promise kept on one platform and quietly broken on the other is worse than two honest promises.

| | Android | iOS |
|---|---|---|
| Taps to log | **One.** Tag → app, no prompt | **Two.** Tag → system notification → tap it |
| How | `NDEF_DISCOVERED` intent filter + an AAR as the last record | Background tag reading delivers a universal link to the app |
| Whose limit | — | Apple's, deliberately: user interaction is required before any app is brought forward |

The iOS second tap is not something better engineering removes. Apple requires the notification tap for privacy, so the design target there is to make it the *only* interaction — no app launch, no screen, no confirmation dialog of our own.

**This is what the chip has to carry, and it settles the format.** iOS background reading accepts a universal link, which means an `https` URL on a domain with an associated-domain entitlement. A custom scheme is dead on arrival there. So the tag carries a URL on a **domain we control** — never a server address:

- The app never fetches that URL. It reads the id out of the path and posts to whatever server its settings name, so the host in the chip is an *identity*, not an *address*.
- Android matches the intent filter by string comparison and never resolves DNS, so the domain does not even have to exist for the app path to work.
- Which means the backend can move host, provider or continent and **no sticker is ever rewritten**. Putting a deployment's address on a chip is the one decision here that would be expensive to undo.
- And a phone with no app installed still gets a real web page, which is the only onboarding a sticker can offer a stranger.

---

## 4. Prior art, and why it isn't enough

| Solution | What it does | Why it falls short |
|---|---|---|
| **TagTrack: NFC + QR Habits** (App Store, iOS 18+) | Closest existing product. NFC + QR + widgets; increase/reduce/maintain habit types; XP, badges, 9 levels, heatmaps. Free with IAP (lifetime $11.99). Local storage + iCloud. | iOS only. Conventional reminders, not interval-aware. No backend, no multi-person. |
| **NFC2Log** (App Store) | Generic tag-driven event logging | A log, not a goal system |
| **Home Assistant Companion** | First-class tags: `Settings → Tags → Create Tag`. Fires **`tag_scanned`** with `tag_id` **and `device_id`**, so one tag routes per person. Unlimited automations. | Requires an HA server. **On iPhone, HA-written tags always ask for confirmation** — the documented workaround is a blank tag plus a Shortcuts automation. Powerful, but not a product other people can adopt. |
| **Streaks / Waterllama / WaterMinder + Shortcuts** | Mature apps with Shortcuts actions; NFC arrives via personal automations | Each app is a silo. No unified view across habits, no cross-habit reminder logic. |
| **DIY Shortcuts + Apple Health** (e.g. hulry.com) | Tap sticker → logs 250 ml to Apple Health with **no confirmation**. It works. | The author **removed the reminder portion because it proved counterproductive** — precisely the piece that matters most. |

**The gap:** everything solves *logging*. Nothing solves *"spread my goal across the day, notice when I'm actually behind, tell me then, and stay quiet otherwise."*

---

## 5. The reminder engine is the hard part

| Strategy | Pros | Cons |
|---|---|---|
| **Local notifications** | Work offline. Cancel instantly on tap. No infrastructure. | iOS enforces a hard **64 pending notifications per app** limit — easily exhausted with several habits, requiring rolling rescheduling and DST handling. On Android, OEM process killers can kill the rescheduler. |
| **Server push (APNs/FCM)** | The server knows real state and can send computed, contextual messages. Works after weeks of the app being closed. Multi-device. | Needs a backend, a scheduler and push credentials. Fails without connectivity. |
| **Web Push in a PWA** | No app stores | ❌ **Ruled out for the core.** On iOS it only works when installed to the Home Screen, there is no Background Sync, and Safari storage quotas are tight. Too fragile for something that must fire every day. |

**Recommendation: hybrid.** Local notifications as the base (fast, offline, instantly cancellable on tap) plus server push as the safety net and for computed messages. The server owns *state*; the device owns *timely delivery*.

---

## 6. Two problems that hurt if not designed for on day one

1. **Idempotency / double taps.** NFC fires twice easily — bounce, or a user unsure whether it registered. Without a per-habit deduplication window, a 2 L day gets recorded as 3.5 L.
2. **Offline queueing.** If logging is a Shortcuts `Get Contents of URL` call and there is no connectivity, **the request fails silently and the entry is lost forever**. This is the strongest technical argument for a native app over an automation-only setup: the app queues and retries.

---

## 7. Recommendation

### Do not build
- A generic NFC reader/writer (NFC Tools already does it better).
- A PWA as the primary product.
- Anything requiring end users to understand NDEF.
- Anti-cloning / NTAG 424 support early — it adds nothing to the use case.
- Heavy gamification (XP, badges, levels) — TagTrack already competes there.

### Build, in phases
1. **Validate with zero code.** A few Shortcuts or MacroDroid automations writing to Apple Health / Health Connect / a spreadsheet. The point is to confirm the *tapping habit itself* sticks before any architecture exists.
2. **Backend + logging core.** Habits, tags, events, window computation, streaks, and a scheduler evaluating "window expired without an event."
3. **Mobile app.** Dashboard, local notifications with instant cancellation, offline queue, tag writing, and on Android the genuinely instant tap.
4. **Multi-person.** Accounts, shared tags, challenges.

---

## 8. Non-negotiable constraints

1. **Screen on and device unlocked**, on both platforms. There is no way around it.
2. **iOS will never foreground an app without a tap**, except via Shortcuts.
3. **On iOS, every tag requires the user to create an automation by hand.** This is the single biggest scaling obstacle for a product; it cannot be automated. Mitigate with in-app guidance and a shareable iCloud shortcut template.
4. **NTAG215 tags are cloneable.** Never put secrets on a tag.
5. **Metal blocks NFC** without ferrite-backed tags.
6. **64 pending local notifications on iOS**, OEM killers on Android. Design the scheduler around both.
7. **Automation-only logging loses entries when offline**, silently.

---

## Sources

- [NXP NTAG213/215/216 datasheet (PDF)](https://www.nxp.com/docs/en/data-sheet/NTAG213_215_216.pdf) — memory, PWD/PACK, AUTH0
- [NTAG 213/215/216 product page — NXP](https://www.nxp.com/products/NTAG213_215_216)
- [NTAG 424 DNA — NXP](https://www.nxp.com/products/rfid-nfc/nfc-hf/ntag-for-tags-and-labels/ntag-424-dna-424-dna-tagtamper-advanced-security-and-privacy-for-trusted-iot-applications:NTAG424DNA) and [AN12196 (PDF)](https://www.nxp.com/docs/en/application-note/AN12196.pdf) — SUN/SDM, CMAC
- [Adding Support for Background Tag Reading — Apple Developer](https://developer.apple.com/documentation/corenfc/adding-support-for-background-tag-reading)
- [NFC iOS: Open app directly without tapping on NFC Notification — Apple Dev Forums](https://developer.apple.com/forums/thread/123542) — confirmation of the hard limit
- [iOS Background NFC Tag Reading — GoToTags](https://gototags.com/help/ios/nfc/reading/background) — unavailability conditions
- [Using NFC Tags and Tap Automations To Trigger Shortcuts — MacMost](https://macmost.com/using-nfc-tags-and-tap-automations-to-trigger-shortcuts.html) — "Run Immediately"
- [NFC with Apple Shortcuts — NFCFYI](https://nfcfyi.com/guide/nfc-apple-shortcuts/) — UID-based trigger, not NDEF
- [Seamless Home Assistant NFC Automations on iPhone — vNinja](https://vninja.net/2025/01/02/nfc-tags-iphone-home-assistant/) — iPhone confirmation workaround
- [Universal Links, NFC & QR Tags — Home Assistant Companion Docs](https://companion.home-assistant.io/docs/integrations/universal-links/)
- [Automation triggers `tag_scanned` — Home Assistant](https://www.home-assistant.io/docs/automation/trigger/)
- [NFC basics — Android Developers](https://developer.android.com/develop/connectivity/nfc/nfc) and [Advanced NFC](https://developer.android.com/develop/connectivity/nfc/advanced-nfc)
- [Secure NFC — Android Open Source Project](https://source.android.com/docs/core/connect/secure-nfc)
- [Trigger: NFC Tag — MacroDroid Wiki](https://macrodroidforum.com/wiki/index.php/Trigger:_NFC_Tag)
- [MacroDroid vs Tasker vs Automate (2026) — Droid Rooter](https://www.droidrooter.com/blog/macrodroid-vs-tasker-vs-automate-2026/) — OEM battery killers
- [TagTrack: NFC + QR Habits — App Store](https://apps.apple.com/us/app/tagtrack-nfc-qr-habits/id6754224455)
- [NFC2Log — App Store](https://apps.apple.com/bb/app/nfc2log/id6741135684)
- [Building a Water Consumption Tracker Using NFC Stickers — Hulry](https://hulry.com/nfc-water-consumption-tracker/)
- [Automating Habit Tracking with Streaks & Shortcuts — The Sweet Setup](https://thesweetsetup.com/automating-habit-tracking-streaks-shortcuts/)
- [Shortcuts – Log health sample — Apple Community](https://discussions.apple.com/thread/255593910)
- [PWA iOS Limitations and Safari Support 2026 — MagicBell](https://www.magicbell.com/blog/pwa-ios-limitations-safari-support-complete-guide)
- [react-native-nfc-manager — GitHub](https://github.com/revtel/react-native-nfc-manager) and [launching an app through NFC on Android (#350)](https://github.com/revtel/react-native-nfc-manager/issues/350)
- [Expo Notifications docs](https://docs.expo.dev/versions/latest/sdk/notifications/) and [the 64-notification limit — Apple Dev Forums](https://developer.apple.com/forums/thread/811171)
- [How-To: Creating an iOS App Clip and Launching It with an NFC Tag — ST Blog](https://blog.st.com/ios-app-clip/)
