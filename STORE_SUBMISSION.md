# vital ○ — App Store & Google Play submission guide

The store build lives on the `store-release` branch. It's the same `index.html` app wrapped in
Capacitor 9 with native Bluetooth, and all data stays on the device (no Netlify relay, no AI coach,
no Google Fonts, no analytics).

> I'm not a lawyer. The policies below are written to match what the app actually does (stores data
> on the device only). If you add accounts, cloud sync, the AI coach, payments, or sell rings with
> the app, the policies and the store answers **must** change first.

---

## 0. Before anything else

1. **Set a support email.** Replace `CONTACT_EMAIL_HERE` in `legal/privacy.html` and `legal/terms.html`.
   Release builds (`npm run build -- --release`) refuse to build until you do.
2. **Check the app ID.** It's `com.aakarshjain.vital` in `capacitor.config.json`, `android/app/build.gradle`
   and the Xcode project. You **can't change it after the first upload**. If your existing Android
   build used a different ID, tell me and I'll switch it.
3. **Host the legal pages at a public URL.** Both stores need a privacy policy link. Once this branch is
   merged, Netlify serves them at `https://<your-netlify-site>/legal/privacy.html` (and `terms.html`,
   `disclaimer.html`). The same files ship inside the app (Settings → Legal).

## 1. Build

```bash
npm ci
npm run build        # bundles shim, fonts, legal pages into www/
npx cap sync         # copies www/ into ios/ and android/
python3 scripts/test-native-shim.py   # 19 automated checks (BLE, storage, consent, delete)
```

- **Android:** `cd android && ./gradlew assembleDebug` gives a debug APK.
  The **Android build** GitHub Action builds a debug APK on every push. With these secrets set it also builds a signed
  `.aab` for Play: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`.
  Make the upload key once with:
  `keytool -genkeypair -v -keystore upload.jks -alias vital -keyalg RSA -keysize 2048 -validity 10000`,
  then `base64 -w0 upload.jks`. Back up the `.jks`, and never commit it.
- **iOS (no Mac):** the **iOS build → TestFlight** Action archives on GitHub's macOS runner and uploads to App
  Store Connect. Secrets: `APPLE_TEAM_ID`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_P8_BASE64`
  (App Store Connect → Users and Access → Integrations → App Store Connect API → generate a key with the "App Manager" role).
  Create the app record in App Store Connect first, with bundle ID `com.aakarshjain.vital`.

## 2. What's already handled in the code

| Requirement | Where |
|---|---|
| Play target API 36+ (required since Aug 31, 2026) | targets **37** (`android/variables.gradle`) |
| Android 12+ Bluetooth without location | `BLUETOOTH_SCAN neverForLocation`; location perms capped at Android 11 |
| iOS Bluetooth purpose string | `NSBluetoothAlwaysUsageDescription` in `Info.plist` |
| iOS privacy manifest | `ios/App/App/PrivacyInfo.xcprivacy`: no tracking, no data collected, required-reason APIs declared |
| Export compliance | `ITSAppUsesNonExemptEncryption = false` |
| In-app privacy policy / terms / disclaimer | Settings → Legal; first-run consent screen |
| Age gate + guardian consent | first-run consent screen |
| User data deletion + export | Settings → Your Data |
| No medical claims | SpO₂ labels/copy reworded; "not a medical device" in onboarding, settings and disclaimer |
| No third-party data flows | cloud relay and AI coach disabled in native build; fonts bundled |
| Real app icon + splash | generated from `resources/` |
| iPhone-only, portrait | avoids iPad screenshot and review requirements |

## 3. Google Play Console answers

- **Account type:** a personal account made after Nov 13, 2023 must run a **closed test with 12+ testers for 14 days
  in a row** before production. Start this the day you upload the first `.aab`.
- **Privacy policy URL:** your hosted `legal/privacy.html`.
- **App access:** "All functionality is available without special access" (there are no logins).
- **Ads:** No.
- **Content rating (IARC):** Health & fitness / reference. No violence, no user-generated content, no
  user interaction, doesn't share location. That usually comes out as Everyone / PEGI 3.
- **Target audience:** 13+ (don't select under-13 age groups).
- **Data safety:**
  - "Does your app collect or share any of the required user data types?" → **No.**
    (Data processed only on the device and never sent off it isn't "collected" under Play's definition.)
  - Encrypted in transit → N/A. Deletion request → users can delete in-app.
- **Health apps declaration:** declare it as a health & fitness / activity tracking app that is **not** a medical
  device. Health Connect: **not used.**
- **Permissions declaration:** Bluetooth is used to connect to the user's ring. The Android 11-and-older location
  permission exists only because the OS requires it for BLE scanning, and it isn't used for location.
- **Category:** Health & Fitness.

## 4. App Store Connect answers

- **App Privacy (nutrition label):** **Data Not Collected.**
- **Privacy policy URL:** your hosted `legal/privacy.html`.
- **Age rating:** answer "None" to everything; no medical/treatment information. Result is 4+ (or 9+). Health and
  wellness apps aren't automatically 17+.
- **Category:** Health & Fitness.
- **License agreement:** Apple's standard EULA plus `legal/terms.html` (it already includes Apple's required terms).
- **Encryption:** already answered in `Info.plist` (no non-exempt encryption).
- **Review notes (paste this):**
  > vital is a wellness dashboard for Colmi-family smart rings (R02/R04/R05). It needs a physical ring to show live
  > data; without one the dashboard shows empty "--" values. All data is stored on-device only. There are no
  > accounts, servers, ads or tracking. Bluetooth is used only to connect to the ring. It is not a medical device,
  > and the app says so in onboarding and Settings → Legal.
  >
  > A demo video of pairing and live readings is attached.
- **Attach a short screen recording** of pairing and live readings. Apple usually rejects hardware-dependent apps
  under guideline 2.1 when reviewers can't see them working.

## 5. Rules to keep following (so you stay compliant)

- **Never** say vital diagnoses, detects, prevents or treats anything (sleep apnea, AFib, hypoxia, COVID, etc.).
  That turns it into an FDA-regulated medical device. Keep the wording to wellness: "trends", "estimates", "recovery".
- If you ever send data off the phone (cloud sync, the AI coach, crash reporting, analytics):
  1. Update `legal/privacy.html` and bump `CONSENT_VERSION` in `index.html` so users re-consent.
  2. Ask permission **before** sending, and name who receives it. Apple requires explicit consent before sharing personal data with third-party AI.
  3. Update the Play Data safety form and the App Store privacy label **before** shipping that version.
  4. Health data off-device brings in the FTC Health Breach Notification Rule and state laws (for example,
     Washington's My Health My Data Act), which need separate consent and breach procedures.
- Store screenshots and descriptions must show real app UI, with no fake readings presented as real.
- If you sell rings alongside the app, product-safety, FCC and warranty rules apply to the hardware separately.
