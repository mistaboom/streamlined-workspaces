# Streamlined Workspaces

Launch apps where you choose. Swipe to an empty workspace to open Activities, then swipe back to return to your windows.

Streamlined Workspaces keeps an empty workspace to the left of your windows. GNOME supplies the empty workspace on the right. Tested on Debian 13 with GNOME Shell 48.7 on Wayland.

I maintain this extension on GitHub for the GNOME Shell version I use on Debian. When I upgrade my desktop, development moves with it. Older versions remain available in the Git history and GitHub Releases.

On a fresh login with dynamic workspaces, GNOME opens the Activities Overview on one empty workspace. The desktop preview shrinks and the Dash shows your favorite apps, just like one three-finger swipe up. If GNOME rearranges the displays during login, the extension restores that view on the primary display when the empty session is ready. A swipe in either direction stays there. Launch an app from Activities and an empty workspace appears on each side while the app starts. You can swipe away and launch another app. Each new window opens on the workspace where you launched it when GNOME can identify its launch. An outward swipe stops at an empty edge. Launch an app there and a new empty workspace appears beyond it.

Close the last app window on your current workspace and Activities opens there, just like one three-finger swipe up. Swipe horizontally with three fingers toward a workspace with windows to zoom back into the desktop. A fast flick stops at the first occupied workspace in that direction. Slide back before releasing to stay in Activities. Your windows keep their sizes.

This works with both dynamic and fixed workspaces. Minimized windows still count. Windows pinned to all workspaces don’t. Moving a window or closing one on a different workspace leaves your view alone. If you switch away or the extension is tracking a new app launch there, Activities stays out of the way.

With dynamic workspaces, an empty workspace between two occupied ones stays selected until you leave. Once all windows are closed and no launches are pending, only the selected workspace remains. Fixed-workspace mode uses GNOME’s normal layout.

The top-left indicator shows GNOME’s stretched pill for the workspace you’re viewing. As you swipe toward an empty workspace, its marker grows into a pill while the old pill shrinks. Reverse the swipe and both markers follow your fingers back. When you leave an empty workspace, its marker shrinks away. Open a window there and its dot stays visible when you switch away. With dynamic workspaces, the dot also stays while an app you launched there is starting. Windows pinned to all workspaces don’t count toward these dots.

GNOME Shell launchers share the same placement logic across apps. For example, drag an app icon onto a workspace thumbnail in Activities to launch it there. The extension remembers each launch workspace for up to 60 seconds, even if its number changes. When it matches a new window to its launch, it also prevents a late Wayland activation token from switching you back after you leave. If two requests for the same running app target different workspaces and their windows have no token or process ID that distinguishes them, GNOME handles their placement.

On the desktop with dynamic workspaces, swipe horizontally with three fingers toward an empty workspace to preview Activities. Hold your fingers still to pause the preview, or slide back to unwind it. Finish the swipe on the empty workspace and Activities opens there, just like one swipe up. If you return to your starting workspace, finish on an occupied workspace, or a window lands on the destination before the switch finishes, you stay on the desktop.

Once Activities opens on the empty workspace, start a new three-finger swipe back to zoom into the workspace you just left. The zoom follows your fingers. A fast flick stops at your original workspace. If you change your mind, slide back to the empty workspace to stay in Activities. Opening Activities yourself keeps GNOME’s usual workspace browsing.

With workspaces on all displays, both animated and instantaneous switches finish on the native destination. If workspaces are on the primary display only and you change which display is primary during a swipe, you stay on the workspace where you started. If you have already lifted your fingers, GNOME finishes the switch.

With Quick Settings (including an expanded tile) or the calendar open, start a three-finger touchpad swipe to close the menu. The same swipe continues through GNOME, so you can switch workspaces in one motion.

When you swipe between occupied workspaces, existing window previews follow changes in stacking order. New windows appear when the switch finishes. Workspace cleanup waits until the desktop or Activities swipe finishes so that the workspace list stays stable during the gesture.

## Install

Download `either-edge-workspaces@local.shell-extension.zip` from the [latest release](https://github.com/mistaboom/streamlined-workspaces/releases/latest). Run the following command from the directory containing the download.

```sh
gnome-extensions install --force ./either-edge-workspaces@local.shell-extension.zip
```

On Wayland, log out and sign back in so GNOME Shell loads the new code. On a first installation, enable it in the Extensions app or run the following command.

```sh
gnome-extensions enable either-edge-workspaces@local
```

## Use your saved displays and account at login on Debian 13

From this source checkout, run the command below in a terminal from the desktop account whose layouts GDM should follow. It installs or updates Streamlined Workspaces for the login screen and enables synchronization of that account’s saved GNOME display layouts.

```sh
sudo ./gdm/install
```

Use **Settings → Displays**, choose your primary screen or turn off a screen, then select **Apply → Keep Changes**. Each saved layout is copied to GDM, including its primary display, disabled screens and scale. The next login screen uses the layout for the connected hardware. Configure each new monitor setup once in Displays. The installer enables fractional scaling for the greeter and saves a first-install backup of an existing greeter layout.

At a fresh login screen with one eligible account, Streamlined Workspaces selects the account and lets GDM ask for the password or other configured authentication. Press Escape to return to the chooser. If multiple accounts are listed, choose one as usual. Timed login and authentication methods that determine the account themselves continue through GDM.

The installer also turns off GDM’s routine confirmation countdown for **Restart** and **Power Off**. GNOME can still show a prompt when something is blocking the action.

## Build from source

From the repository root, run the following command. It writes the same installable zip format to the current directory.

```sh
gnome-extensions pack --force --extra-source=COPYING --extra-source=launches.js --extra-source=greeter.js .
```

## Check a swipe

With dynamic workspaces enabled, start on a workspace with a window. Swipe partway toward an empty neighbor and pause with three fingers on the touchpad. The Activities preview should hold its position. Slide back and release on your starting workspace to return to the desktop. Repeat the swipe and finish on the empty workspace to enter Activities.

Watch the outline around the active workspace thumbnail at the top of Activities. Try a slow swipe and a quick flick in each direction, especially at 125% display scaling. Pause halfway through the swipe. The thumbnails should stay hidden as the gap between the large workspaces passes through the center. Near the end of the zoom the entire strip should fade in with all four corners of the outline visible together. Reverse the swipe and check that the strip fades back out. After landing, use Super to close and reopen Activities on the same workspace. The outline should look identical.

Swipe all the way to an empty workspace and hold your fingers still for a second. Lift them without moving. Watch the inside of each rounded corner as the top bar changes color. The border should keep the same thickness without a square of accent color flashing inside the curve. Repeat at the other edge.

From there, start a new three-finger swipe back toward your windows. Pause halfway and check that the zoom holds still. Reverse and release on the empty workspace, then flick back quickly. Your original workspace should fill the screen and accept input immediately. Repeat at the other edge and try several quick round trips. Open Activities with Super and check that a horizontal swipe stays in Activities.

To check window stacking, open two overlapping windows on one workspace and a window on its neighbor. Start swiping toward the occupied neighbor and hold. While it is held, have another window open on that workspace and raise one of the original windows. The original window previews should restack in the same order as their windows. A newly opened window appears when the swipe finishes.

Repeat with the extension disabled during the swipe. Finish the gesture, check the workspace you landed on, then re-enable the extension. To inspect Shell errors from this test, run the following command.

```sh
journalctl --user -b _COMM=gnome-shell --since '5 minutes ago'
```

Shell 48.7 builds the swipe from a snapshot of window clones. The extension follows GNOME’s approach of restacking only clones that belong to the snapshot, including separate handling for desktop backgrounds in the 48 implementation. [Upstream GNOME Shell fix](https://github.com/GNOME/gnome-shell/commit/e7e6de300cfb87c0f91738861b545017e5290ef9)

## Credits

Mistaboom designed and tested the workspace behavior. OpenAI Codex wrote substantial portions of the JavaScript and helped test the extension on GNOME Shell 48.7.

## License

GPL-2.0-or-later. See [COPYING](COPYING).
