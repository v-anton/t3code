# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## While you use T3 Code on a computer

Your phone stays quiet while you are active in T3 Code on web or desktop. If you leave a finished thread unread or a request unanswered, your phone alerts you once.

- **What counts as active**: T3 Code is the window in front, and you typed, clicked, or moved the mouse in the last two minutes.
- **When your phone takes over**: About two minutes after your last input, or about ten seconds after you switch to another app or close T3 Code. In the desktop app on macOS and Windows, locking the computer also counts as leaving.
- **Which sessions count**: The desktop app on its own machine, a browser signed in with the link that `t3` prints when it starts, and web or desktop apps connected through T3 Connect. A browser paired with any other link or QR code does not count, so your phone still alerts you while you use it.

To get every alert right away, turn off **Settings → Sharing & access → Hold phone alerts while I'm active** on web, desktop, or mobile. The setting appears when **Publish agent activity** (**Agent activity** on mobile) is on.

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.
