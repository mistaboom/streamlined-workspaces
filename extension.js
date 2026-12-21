// SPDX-License-Identifier: GPL-2.0-or-later
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import {TransientSignalHolder} from 'resource:///org/gnome/shell/misc/signalTracker.js';
import {PopupAnimation} from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Workspace} from 'resource:///org/gnome/shell/ui/workspace.js';
import {MonitorGroup, WorkspaceGroup} from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';
import {ThumbnailsBox} from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import {WorkspacesDisplay} from 'resource:///org/gnome/shell/ui/workspacesView.js';

import {watchLoginChooser} from './greeter.js';
import {WorkspaceLaunches} from './launches.js';

// Prefer a window on the left edge. Workspace membership alone can include
// a window before it has a compositor actor, or while it is closing.
function findWindow(left, leftHasMembers) {
    if (!leftHasMembers) {
        const focus = global.display.focus_window;
        if (focus && !focus.is_on_all_workspaces() &&
            focus.get_compositor_private()?.is_destroyed() === false)
            return focus;
    }

    let otherWindow = null;
    for (const actor of global.get_window_actors()) {
        const window = actor.get_meta_window();
        if (window.is_on_all_workspaces())
            continue;
        if (!leftHasMembers || window.get_workspace() === left)
            return window;
        otherWindow = window;
    }
    return otherWindow;
}

// The 48.7 tracker treats a recently removed splash window as occupied.
// Lend it that predicate only for its synchronous check. A real removal
// during the check replaces the marker and must survive cleanup.
const protectedWorkspace = {get_window_type: () => Meta.WindowType.SPLASHSCREEN};

function onPanelMenuGesture(menu, actor, event) {
    if (event.type() !== Clutter.EventType.TOUCHPAD_SWIPE ||
        event.get_gesture_phase() !== Clutter.TouchpadGesturePhase.BEGIN ||
        event.get_touchpad_gesture_finger_count() !== 3 ||
        global.stage.get_grab_actor() !== actor || !menu.isOpen ||
        (actor !== menu.actor && actor !== menu._activeMenu?.actor))
        return Clutter.EVENT_PROPAGATE;

    // BEGIN's capture path already starts at the popup grab. Release it and
    // give GNOME the same BEGIN it would receive with the menus closed.
    menu.close(PopupAnimation.FULL);
    const grab = global.stage.get_grab_actor();
    if (!grab || grab === global.stage)
        global.stage.event(event, true);
    return Clutter.EVENT_STOP;
}

function watchPanelMenus(holder) {
    const {dateMenu, quickSettings} = Main.panel.statusArea;
    const quickMenu = quickSettings?.menu;
    const watch = (menu, actor) => actor.connectObject(
        'captured-event::touchpad', onPanelMenuGesture.bind(null, menu), holder);

    for (const menu of [dateMenu?.menu, quickMenu]) {
        if (menu)
            watch(menu, menu.actor);
    }

    // Expanded tiles grab their own actors. Shell adds those actors to the
    // overlay, including tiles added after the extension is enabled.
    const overlay = quickMenu?._overlay;
    if (overlay) {
        for (const actor of overlay.get_children())
            watch(quickMenu, actor);
        overlay.connectObject(
            'child-added', (_overlay, actor) => watch(quickMenu, actor),
            'child-removed', (_overlay, actor) => actor.disconnectObject(holder), holder);
    }
}

function overviewSwipeActive() {
    if (!Main.overview.visible)
        return false;
    const display = Main.overview._overview?.controls._workspacesDisplay;
    return display?._gestureActive && display.mapped;
}

function workspaceIsEmpty(workspace) {
    return workspace.list_windows().every(window => window.is_on_all_workspaces());
}

function followIndicatorSwipe(indicators, occupied, holder) {
    let spacing = 0;

    const update = () => {
        const rtl = indicators.get_text_direction() === Clutter.TextDirection.RTL;
        let preceding = 0;
        let remainder = 0;
        let index = 0;
        for (const dot of indicators.get_children()) {
            if (dot.destroying) {
                dot.hide();
                continue;
            }

            // Shell's expansion follows the workspace under the fingers, even
            // before release. An unoccupied marker takes up zero space at rest.
            const weight = occupied[index++] ? 1 : dot.expansion;
            dot.visible = weight > 0;
            if (!dot.visible)
                continue;

            // A box normally inserts a whole gap as soon as a child is shown.
            // Grow only the part of the gap shared with a preceding marker.
            const gap = Math.round(spacing * Math.max(0, preceding + weight - 1));
            preceding = Math.min(1, preceding + weight);
            dot.margin_left = rtl ? 0 : gap;
            dot.margin_right = rtl ? gap : 0;
            dot.opacity = Math.round(255 * Math.sqrt(weight));
            if (weight < 1) {
                const [, baseWidth] = dot._dot.get_preferred_width(-1);
                const fullWidth = Math.round(baseWidth * dot.widthMultiplier);
                // PanelMenu switches padding when a fractional size is rounded
                // down by its parent. Share whole pixels between emerging and
                // departing empty dots so their combined width stays steady.
                const exact = fullWidth * weight + remainder;
                const width = Math.clamp(Math.round(exact), 1, Math.max(1, fullWidth - 1));
                remainder = exact - width;
                dot.set_width(width);
            } else if (dot.natural_width_set) {
                dot.set_width(-1);
            }
        }
    };

    const restyle = () => {
        if (!indicators.get_stage())
            return;
        spacing = Math.round(indicators.get_theme_node().get_length('spacing'));
        indicators.layout_manager.spacing = 0;
        update();
    };
    indicators.connectObject('style-changed', restyle, GObject.ConnectFlags.AFTER,
        'destroy', () => {
            holder.disconnectObject(indicators);
            holder.destroy();
        }, holder);
    indicators._workspacesAdjustment.connectObject('notify::value', update, holder);
    holder.connectObject('destroy', () => {
        indicators.layout_manager.spacing = spacing;
        for (const dot of indicators.get_children()) {
            dot.set_width(-1);
            dot.set({margin_left: 0, margin_right: 0, opacity: 255, visible: true});
        }
    }, indicators);
    restyle();
    return update;
}

function watchWorkspaceIndicators(launches, holder) {
    const manager = global.workspace_manager;
    const occupied = [];
    let indicators = null;
    let signals = null;
    let update = null;
    const sync = () => {
        const panel = Main.panel.statusArea.activities?.get_children()
            .find(child => typeof child._getActiveIndicators === 'function');
        occupied.length = manager.n_workspaces;
        for (let i = 0; i < occupied.length; i++)
            occupied[i] = !workspaceIsEmpty(manager.get_workspace_by_index(i));
        for (const {workspace} of launches.pending) {
            const index = workspace.index();
            if (index >= 0 && index < occupied.length)
                occupied[index] = true;
        }

        if (panel !== indicators) {
            signals?.destroy();
            indicators = panel;
            if (panel) {
                signals = new TransientSignalHolder(holder);
                update = followIndicatorSwipe(panel, occupied, signals);
                panel._workspacesAdjustment.connectObject('notify::upper', sync, signals);
            } else {
                signals = null;
                update = null;
            }
        }
        if (!indicators)
            return;

        // A newly appended dot can briefly follow a retiring one. Shell uses
        // raw child indices for its native expansion and opacity.
        indicators._getActiveIndicators().forEach((dot, i) => {
            if (indicators.get_child_at_index(i) !== dot)
                indicators.set_child_at_index(dot, i);
        });
        indicators._updateExpansion();
        update();
    };
    Main.sessionMode.connectObject('updated', sync, holder);
    sync();
    return sync;
}

function restoreLoginOverview(launches, holder) {
    const {layoutManager, overview} = Main;
    if (!layoutManager._startingUp || Meta.is_restart())
        return;

    // A monitor relayout hides the native window picker, even during login.
    const startup = new TransientSignalHolder(holder);
    let layoutChanged = false;
    layoutManager.connectObject(
        'monitors-changed', () => { layoutChanged = true; },
        'startup-complete', () => {
            startup.destroy();
            if (layoutChanged && !overview.visibleTarget && Main.actionMode === Shell.ActionMode.NORMAL &&
                Meta.prefs_get_dynamic_workspaces() && !launches.pending.size &&
                workspaceIsEmpty(global.workspace_manager.get_active_workspace()))
                overview.show();
        }, startup);
}

// Match the windows in the picker, excluding those pinned to every workspace.
function isAppWindow(window) {
    return !window.skip_taskbar && !window.is_on_all_workspaces();
}

function watchLastWindow(launches, returnSwipe, owner) {
    // Shell can run pending redraws during logout, after destroying its UI.
    // Retire the close hook and any queued overview entry with that UI.
    const holder = new TransientSignalHolder(owner);
    Main.layoutManager.uiGroup.connectObject('destroy', () => holder.destroy(), holder);

    const canOpen = (workspace, closing = null) =>
        workspace?.active && Main.actionMode === Shell.ActionMode.NORMAL &&
        !Main.layoutManager._startingUp && !Main.overview.visible &&
        !Main.wm._workspaceAnimation._switchData &&
        !workspace.list_windows().some(w => w !== closing && isAppWindow(w)) &&
        ![...launches.pending].some(request => request.workspace === workspace);

    // A workspace also emits window-removed on moves. Unmanaging is a real
    // close and still provides the original workspace and the closing actor.
    const signal = GObject.signal_lookup('unmanaging', Meta.Window);
    const hook = GObject.signal_add_emission_hook(signal, 0, (_hint, [window]) => {
        if (!isAppWindow(window))
            return true;
        const workspace = window.get_workspace();
        const actor = window.get_compositor_private();
        if (!actor || (!actor.visible && !window.minimized) || !canOpen(workspace, window))
            return true;

        const pending = new TransientSignalHolder(holder);
        global.workspace_manager.connectObject('active-workspace-changed', () => {
            // Removing an empty workspace to the left also changes the index.
            if (!workspace.active)
                pending.destroy();
        }, pending);
        workspace.connectObject('window-added', (_workspace, added) => {
            if (isAppWindow(added))
                pending.destroy();
        }, pending);

        // Showing Activities hides the desktop, so let the native close effect
        // finish first. With animations off the actor dies before window removal.
        actor.connectObject('destroy', () => {
            const laters = global.compositor.get_laters();
            let id = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
                id = 0;
                pending.destroy();
                if (canOpen(workspace)) {
                    Main.overview.show();
                    returnSwipe.remember(workspace);
                }
                return GLib.SOURCE_REMOVE;
            });
            pending.connect('destroy', () => {
                if (id)
                    laters.remove(id);
            });
        }, pending);
        return true;
    });
    holder.connect('destroy', () => GObject.signal_remove_emission_hook(signal, hook));
}

// A new window can cancel the preview before Mutter gives it an actor.
// Shell 48 retries on idle, even if the view has already been destroyed.
// Keep the same retry, but tie its lifetime to the workspace view.
function guardWindowPreview(original) {
    return function (window) {
        if (window.get_compositor_private())
            return original.call(this, window);

        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this.disconnect(destroyId);
            if (window.get_compositor_private() && window.get_workspace() === this.metaWorkspace)
                original.call(this, window);
            return GLib.SOURCE_REMOVE;
        });
        const destroyId = this.connect('destroy', () => GLib.source_remove(id));
    };
}

function thumbnailStrips(controls) {
    const views = controls._workspacesDisplay._workspacesViews;
    return [controls._thumbnailsBox, ...views.map(view => view._thumbnails)].filter(Boolean);
}

// Shell interpolates the two edges separately. Single-precision rounding
// can turn a 61px outline into 61.000004px, growing its Cairo texture by
// one pixel. Preserve the fractional position but keep the width exact.
const ThumbnailWidth = GObject.registerClass(
class StreamlinedThumbnailWidth extends Clutter.Constraint {
    vfunc_update_allocation(_actor, frame) {
        frame.x1 = frame.x2 - Math.round(frame.get_width());
    }
});

function watchThumbnailWidths(hooks, holder) {
    const attached = new WeakSet();
    function attach(box) {
        const indicator = box._indicator;
        if (attached.has(indicator))
            return;
        attached.add(indicator);
        const constraint = new ThumbnailWidth();
        indicator.add_constraint(constraint);
        holder.connectObject('destroy', () => indicator.remove_constraint(constraint), indicator);
    }

    hooks.overrideMethod(ThumbnailsBox.prototype, '_createThumbnails', original =>
        function () {
            attach(this);
            return original.call(this);
        });
    for (const box of thumbnailStrips(Main.overview._overview.controls))
        attach(box);
}

function revealThumbnails(box, state, owner) {
    // Secondary strips can disappear during a monitor change.
    const signals = new TransientSignalHolder(owner);
    box.connectObject('destroy', () => signals.destroy(), signals);

    const indicator = box._indicator;
    const offset = indicator.translation_x;
    const opacity = box.opacity;

    // The gap between the large workspaces briefly exposes the strip before
    // covering it again. Fade it in over the last fifth of the zoom, once
    // the desktop clears the lower corners. Leave its layout untouched.
    state.connectObject('notify::value', () => {
        const t = Math.clamp((state.value - 0.8) / 0.2, 0, 1);
        box.opacity = Math.round(255 * t * t * (3 - 2 * t));
    }, signals);

    // Keep the native outline centered on its thumbnail throughout the
    // fade. Otherwise the gap between thumbnails cuts into its inner edge.
    indicator.connectObject('notify::allocation', () => {
        if (state.value === 1) {
            indicator.translation_x = offset;
            return;
        }
        const target = box._thumbnails[Math.round(box._scrollAdjustment.value)];
        if (!target?.has_allocation())
            return;
        const frame = indicator.get_allocation_box();
        const cell = target.get_allocation_box();
        indicator.translation_x = offset + (cell.x1 + cell.x2 - frame.x1 - frame.x2) / 2;
    }, signals);
    signals.connectObject('destroy', () => {
        indicator.translation_x = offset;
        box.opacity = opacity;
    }, indicator);
}

// Let the desktop swipe drive Shell's window picker without taking its input
// grab. Emitting overview::showing before landing would cancel that swipe.
function previewActivities(holder) {
    const {overview, layoutManager} = Main;
    const controls = overview._overview.controls;
    const display = controls._workspacesDisplay;
    let opacities = null;
    let thumbnailBoxes = [];
    let thumbnailSignals = null;

    function restoreThumbnails() {
        thumbnailSignals?.destroy();
        thumbnailSignals = null;
    }

    function cancel() {
        if (!opacities)
            return;

        restoreThumbnails();
        for (const [group, opacity] of opacities)
            group.opacity = opacity;
        opacities = null;
        for (const box of thumbnailBoxes)
            box._destroyThumbnails();
        thumbnailBoxes = [];
        controls.gestureProgress(0);
        controls._stateAdjustment.gestureInProgress = false;
        display._gestureActive = false;
        display.hide();
        // A normal Super-key or vertical-gesture entry can take over the view.
        if (!overview.visible) {
            overview._coverPane.hide();
            layoutManager.hideOverview();
        }
    }

    holder.connect('destroy', cancel);

    function update(monitors, progress) {
        if (progress <= 0) {
            cancel();
            return;
        }
        if (!opacities) {
            controls.prepareToEnterOverview();
            // Native workspace views otherwise activate the nearest workspace
            // when the shared scroll adjustment crosses the halfway point.
            display._gestureActive = true;
            for (const view of display._workspacesViews)
                view.startTouchGesture();
            controls._stateAdjustment.gestureInProgress = true;
            // Shell normally builds these on "showing". Allocate the same strip
            // now so its height doesn't change the workspace size at handoff.
            thumbnailBoxes = thumbnailStrips(controls).filter(box => box._thumbnails.length === 0);
            thumbnailSignals = new TransientSignalHolder();
            for (const box of thumbnailBoxes) {
                revealThumbnails(box, controls._stateAdjustment, thumbnailSignals);
                box._createThumbnails();
            }

            opacities = new Map(monitors.map(group => [group, group.opacity]));
            for (const group of monitors)
                group.opacity = 0;
            layoutManager.overviewGroup.set_child_above_sibling(overview._coverPane, null);
            overview._coverPane.show();
            layoutManager.showOverview();
        }
        controls.gestureProgress(progress);
    }

    function finish() {
        if (!opacities) {
            overview.show();
            return;
        }
        restoreThumbnails();
        opacities = null;
        thumbnailBoxes = [];
        // The desktop has activated the destination and released its clones.
        // Complete the same picker at its current scale, including its modal grab.
        display._endTouchGesture();
        overview._gestureUpdate(null, 1);
        overview._gestureEnd(null, 0, 1);
    }

    return {update, cancel, finish};
}

// After a close there is no single origin. Keep the nearest occupied
// workspace on each side, including across gaps in a fixed layout.
function nearbyDesktops(source) {
    const manager = global.workspace_manager;
    const targets = [];
    for (const step of [-1, 1]) {
        for (let i = source.index() + step; i >= 0 && i < manager.n_workspaces; i += step) {
            const workspace = manager.get_workspace_by_index(i);
            if (workspace.list_windows().some(isAppWindow)) {
                targets.push(workspace);
                break;
            }
        }
    }
    return targets;
}

// Follow the picker's scroll adjustment through release, including interrupted
// snaps. A separate zoom animation would drift from the workspace strip.
function watchReturnSwipe(hooks, resumeCheck, holder) {
    const {overview} = Main;
    const controls = overview._overview.controls;
    const display = controls._workspacesDisplay;
    const scroll = display._scrollAdjustment;
    const state = controls._stateAdjustment;
    let signals = null;
    let finish = null;

    const cancel = () => signals?.destroy();
    hooks.overrideMethod(WorkspacesDisplay.prototype, '_endTouchGesture', original =>
        function () {
            original.call(this);
            // Shell activates the destination just before this callback,
            // even for a zero-duration snap.
            finish?.();
            resumeCheck();
        });

    function remember(source, origin = null) {
        cancel();
        if (!overview.visibleTarget || (origin && workspaceIsEmpty(origin)))
            return;

        const empty = origin ? workspaceIsEmpty : ws => !ws.list_windows().some(isAppWindow);
        let targets = [];
        let tracking = null;
        let entering = !origin && overview.animationInProgress;
        function restore() {
            if (!tracking)
                return;
            tracking.destroy();
            tracking = null;
            if (overview.visibleTarget && !state.get_transition('value'))
                controls.gestureProgress(1);
            state.gestureInProgress = false;
        }

        signals = new TransientSignalHolder(holder);
        signals.connect('destroy', () => {
            signals = null;
            finish = null;
            restore();
        });
        overview.connectObject('hiding', cancel, signals);
        controls._searchController.connectObject('notify::search-active', cancel, signals);
        controls.dash.showAppsButton.connectObject('notify::checked', cancel, signals);
        global.workspace_manager.connectObject('active-workspace-changed', () => {
            if (source.active)
                return;
            if (!tracking || !targets.some(ws => ws.active && scroll.value === ws.index()))
                cancel();
        }, signals);
        if (origin) {
            const checkWindows = () => {
                if (empty(origin) || !empty(source))
                    cancel();
            };
            origin.connectObject('window-removed', checkWindows, signals);
            source.connectObject('window-added', checkWindows, signals);
        }

        function startTracking() {
            // New windows can briefly belong to the active workspace before
            // launch placement. Resolve both sides at the start of the swipe.
            targets = origin ? [origin] : nearbyDesktops(source);
            if (!targets.length)
                return;
            tracking = new TransientSignalHolder(signals);
            for (const box of thumbnailStrips(controls))
                revealThumbnails(box, state, tracking);
            if (origin)
                return;

            for (const target of targets) {
                target.connectObject('window-removed', () => {
                    if (empty(target)) {
                        targets = targets.filter(ws => ws !== target);
                        updateZoom();
                    }
                }, tracking);
            }
        }

        display._swipeTracker.connectObject('begin', (tracker, monitor) => {
            if (display._workspacesOnlyOnPrimary && monitor !== display._primaryIndex)
                return;
            const event = Clutter.get_current_event();
            if (!display._gestureActive || !source.active || (!tracking && !empty(source)) ||
                event?.type() !== Clutter.EventType.TOUCHPAD_SWIPE ||
                event.get_touchpad_gesture_finger_count() !== 3 ||
                (origin && !Meta.prefs_get_dynamic_workspaces()) ||
                (!entering && state.get_transition('value')) ||
                (!tracking && (state.gestureInProgress || (!entering && state.value !== 1)))) {
                cancel();
                return;
            }

            // Regrabbing an unfinished snap keeps the same targets.
            if (!tracking)
                startTracking();
            if (!tracking)
                return;

            // endTouchGesture eases to the already selected index. If the next
            // swipe starts immediately, that ease can overwrite new input.
            scroll.remove_transition('value');

            // Keep Shell's velocity history and intermediate stops, but don't
            // let a fast flick project beyond a desktop we can zoom into.
            let first = 0;
            let last = global.workspace_manager.n_workspaces - 1;
            for (const target of targets) {
                const index = target.index();
                if (index < source.index())
                    first = index;
                else
                    last = index;

                // Overlapping windows may still be arranging themselves.
                for (const group of display._workspacesViews) {
                    const view = group._workspacesView ?? group;
                    const workspace = view._workspaces?.[index] ?? view._workspace;
                    for (const preview of workspace?._windows ?? [])
                        preview.remove_transition('allocation');
                }
            }

            const points = Array.from({length: last - first + 1}, (_, i) => first + i);
            tracker.confirmSwipe(tracker.distance, points, scroll.value, Math.round(scroll.value));
            state.gestureInProgress = true;
        }, signals);
        function updateZoom() {
            if (!tracking)
                return;
            let zoom = 1;
            for (const target of targets)
                zoom = Math.min(zoom, Math.abs(scroll.value - target.index()));
            // A quick swipe can catch the native opening animation. Hand off
            // where the two scales meet, without jumping to the full picker.
            if (entering) {
                if (state.value < zoom)
                    return;
                entering = false;
                state.remove_transition('value');
            }
            controls.gestureProgress(zoom);
        }
        scroll.connectObject('notify::value', updateZoom, signals);
        if (entering) {
            overview.connectObject('shown', () => { entering = false; }, signals);
            state.connectObject('notify::value', () => {
                if (entering)
                    updateZoom();
            }, signals);
        }

        finish = () => {
            if (!tracking)
                return;
            // A window arriving behind a post-close swipe shouldn't undo
            // the zoom once the user has reached an occupied desktop.
            if (overview.visibleTarget && targets.some(ws => ws.active && !empty(ws)) &&
                (!origin || (Meta.prefs_get_dynamic_workspaces() && empty(source)))) {
                tracking = null;
                cancel();
                overview._gestureEnd(null, 0, 0);
            } else if (source.active) {
                restore();
            } else {
                cancel();
            }
        };
    }

    return {remember, cancel};
}

function watchWorkspaceSwitches(hooks, returnSwipe, resumeCheck, holder) {
    const animation = Main.wm._workspaceAnimation;
    const controller = Object.getPrototypeOf(animation);
    const preview = previewActivities(holder);
    let swipeSignals = null;
    let landing = null;

    // A vertical gesture or Super can take over either preview.
    const controls = Main.overview._overview.controls;
    for (const method of ['gestureBegin', 'prepareToEnterOverview', '_shiftState']) {
        hooks.overrideMethod(Object.getPrototypeOf(controls), method, original =>
            function (...args) {
                preview.cancel();
                returnSwipe.cancel();
                return original.apply(this, args);
            });
    }

    function stopTracking() {
        swipeSignals?.destroy();
        swipeSignals = null;
    }

    animation._swipeTracker.connectObject('begin', () => {
        stopTracking();
        landing = null;
        const data = animation._switchData;
        const base = data?.baseMonitorGroup;
        const event = Clutter.get_current_event();
        if (!base || base._workspaceGroups.length < 2 || event?.type() !== Clutter.EventType.TOUCHPAD_SWIPE ||
            event.get_touchpad_gesture_finger_count() !== 3 ||
            !Meta.prefs_get_dynamic_workspaces() || Main.overview.visible ||
            Main.actionMode !== Shell.ActionMode.NORMAL) {
            preview.cancel();
            return;
        }

        // A just-finished Activities swipe can still be easing this adjustment.
        controls._workspacesDisplay._scrollAdjustment.remove_transition('value');

        // The picker pans with the primary group's workspace adjustment. After
        // release each monitor animates on its own clock, so use the same group
        // for zoom even when the gesture started on another display.
        const stripGroup = data.monitors.find(group => group._workspacesAdjustment) ?? base;
        const origin = global.workspace_manager.get_active_workspace();
        const points = stripGroup.getSnapPoints();
        const workspaces = stripGroup._workspaceGroups.map(group => group.workspace);
        const weight = ws => ws !== origin && workspaceIsEmpty(ws) ? 1 : 0;

        const update = () => {
            if (Main.overview.visible || Main.actionMode !== Shell.ActionMode.NORMAL ||
                !Meta.prefs_get_dynamic_workspaces()) {
                preview.cancel();
                return;
            }
            // Interpolate between the two workspaces on screen. A second swipe
            // can interrupt the snap and carry the strip past the first neighbor.
            const progress = Math.clamp(stripGroup.progress, points[0], points.at(-1));
            const right = Math.max(1, points.findIndex(point => point >= progress));
            const left = right - 1;
            const fraction = (progress - points[left]) / (points[right] - points[left]);
            preview.update(data.monitors,
                (1 - fraction) * weight(workspaces[left]) + fraction * weight(workspaces[right]));
        };
        swipeSignals = new TransientSignalHolder(holder);
        stripGroup.connectObject('notify::progress', update, swipeSignals);
        for (const workspace of workspaces)
            workspace.connectObject('window-added', update, 'window-removed', update, swipeSignals);
    }, holder);

    const syncMonitorGroups = () => {
        const data = animation._switchData;
        if (!data)
            return;

        const {monitors} = data;
        const primary = Main.layoutManager.primaryIndex;
        if (monitors.at(-1)?.index === primary)
            return;

        // The primary's completion destroys every group. Ease that group last.
        const index = monitors.findIndex(group => group.index === primary);
        if (index >= 0) {
            monitors.push(monitors.splice(index, 1)[0]);
        } else if (monitors.length === 1 && data.baseMonitorGroup &&
            Meta.prefs_get_workspaces_only_on_primary() && !data.baseMonitorGroup.get_transition('progress')) {
            // A held swipe on the former primary cannot finish this snapshot.
            // An already-released swipe still has its native completion callback.
            landing = null;
            animation._finishWorkspaceSwitch(data);
        }
    };
    syncMonitorGroups();
    Main.layoutManager.connectObject('monitors-changed', () => {
        stopTracking();
        preview.cancel();
        returnSwipe.cancel();
        syncMonitorGroups();
    }, holder);
    global.stage.connectObject('notify::is-grabbed', () => {
        if (!swipeSignals || !global.stage.is_grabbed)
            return;
        stopTracking();
        landing = null;
        preview.cancel();
        // A modal switcher can consume the physical END. Let the tracker
        // cancel a held swipe now, including its native clones and input state.
        const tracker = animation._swipeTracker;
        if (tracker.enabled) {
            tracker.enabled = false;
            tracker.enabled = true;
        }
    }, holder);
    hooks.overrideMethod(controller, '_prepareWorkspaceSwitch', original =>
        function (indices) {
            original.call(this, indices);
            if (this._switchData?.monitors.length > 1)
                syncMonitorGroups();
        });
    hooks.overrideMethod(MonitorGroup.prototype, 'findClosestWorkspace', original =>
        function (progress) {
            const target = original.call(this, progress);
            const event = Clutter.get_current_event();
            landing = null;
            if (!target.active && this === animation._switchData?.baseMonitorGroup &&
                event?.type() === Clutter.EventType.TOUCHPAD_SWIPE &&
                event.get_gesture_phase() === Clutter.TouchpadGesturePhase.END &&
                event.get_touchpad_gesture_finger_count() === 3)
                landing = {target, origin: global.workspace_manager.get_active_workspace()};
            return target;
        });
    hooks.overrideMethod(controller, '_finishWorkspaceSwitch', original =>
        function (switchData) {
            const {target, origin} = landing ?? {};
            landing = null;
            stopTracking();
            // A window may have arrived while the desktop was snapping into place.
            const open = target?.active && Main.actionMode === Shell.ActionMode.NORMAL &&
                !Main.overview.visible && Meta.prefs_get_dynamic_workspaces() &&
                workspaceIsEmpty(target);
            if (!open)
                preview.cancel();
            original.call(this, switchData);
            if (open) {
                preview.finish();
                returnSwipe.remember(target, origin);
            }
            resumeCheck();
        });
}

function hasWorkspaceReservation(workspaces) {
    for (const workspace of workspaces) {
        if (workspace._keepAliveId)
            return true;
        const type = workspace._lastRemovedWindow?.get_window_type();
        if (type === Meta.WindowType.SPLASHSCREEN || type === Meta.WindowType.DIALOG ||
            type === Meta.WindowType.MODAL_DIALOG)
            return true;
    }

    return Shell.WindowTracker.get_default().get_startup_sequences().some(sequence => {
        const index = sequence.get_workspace();
        return index >= 0 && index <= workspaces.length;
    });
}

// A 48.x animation owns a snapshot of clones. A restack can include actors
// that mapped later, and desktop clones belong to the background instead.
function restackClones() {
    if (this._windowRecords.length === 0)
        return;

    let sibling = this._background ?? null;
    for (const actor of global.get_window_actors()) {
        const record = this._windowRecords.find(r => r.windowActor === actor);
        if (!record || record.clone.get_parent() !== this ||
            !this._shouldShowWindow(actor.meta_window))
            continue;

        this.set_child_above_sibling(record.clone, sibling);
        sibling = record.clone;
    }
}

export default class StreamlinedWorkspaces extends Extension {
    enable() {
        if (Main.sessionMode.isGreeter) {
            this._stopWatchingLogin = watchLoginChooser();
            return;
        }

        const tracker = Main.wm._workspaceTracker;
        this._hooks = new InjectionManager();
        this._launches = new WorkspaceLaunches(this._hooks, () => tracker._queueCheckWorkspaces());
        // Shell already coalesces window membership, monitor and launch changes
        // into this check, including while the workspace layout is fixed.
        this._signals = new TransientSignalHolder();
        const syncIndicators = watchWorkspaceIndicators(this._launches, this._signals);
        this._hooks.overrideMethod(Object.getPrototypeOf(tracker), '_checkWorkspaces',
            original => () => {
                const result = this._check(tracker, original);
                syncIndicators();
                return result;
            });
        this._hooks.overrideMethod(WorkspaceGroup.prototype, '_syncStacking',
            () => restackClones);
        this._hooks.overrideMethod(Workspace.prototype, '_doAddWindow', guardWindowPreview);
        this._reordered = global.workspace_manager.connect('workspaces-reordered',
            () => tracker._queueCheckWorkspaces());
        watchPanelMenus(this._signals);
        watchThumbnailWidths(this._hooks, this._signals);
        restoreLoginOverview(this._launches, this._signals);

        const resumeCheck = () => {
            if (this._deferredCheck) {
                this._deferredCheck = false;
                tracker._queueCheckWorkspaces();
            }
        };
        const returnSwipe = watchReturnSwipe(this._hooks, resumeCheck, this._signals);
        watchLastWindow(this._launches, returnSwipe, this._signals);
        watchWorkspaceSwitches(this._hooks, returnSwipe, resumeCheck, this._signals);
        Main.overview._overview?.controls._workspacesDisplay.connectObject(
            'notify::mapped', resumeCheck, this._signals);
        this._queueFreshCheck();
    }

    _check(tracker, original) {
        if (!Meta.prefs_get_dynamic_workspaces()) {
            this._launches.clear();
            return original.call(tracker);
        }
        if (tracker._pauseWorkspaceCheck)
            return original.call(tracker);

        // Both switchers own a snapshot through release and easing. Their
        // completion callbacks (or an unmap in Activities) resume a pending check.
        if (overviewSwipeActive() || Main.wm._workspaceAnimation?._switchData?.monitors[0]) {
            this._deferredCheck = true;
            tracker._checkWorkspacesId = 0;
            return GLib.SOURCE_REMOVE;
        }

        let left = tracker._workspaces[0];
        const leftHasMembers = left.n_windows !== 0;
        const pending = this._launches.pending;
        let reserved = null;
        if (pending.size) {
            reserved = new Map();
            for (const {workspace} of pending)
                reserved.set(workspace, null);
        }
        const leftReserved = reserved?.has(left);
        const window = leftReserved || (reserved && !leftHasMembers)
            ? null : findWindow(left, leftHasMembers);
        if (!window && !reserved) {
            if (hasWorkspaceReservation(tracker._workspaces))
                return original.call(tracker);

            // Shell 48 enforces a minimum of two. Reuse the pending redraw
            // check after each removal so synchronous workspace-change listeners
            // can activate, populate or reserve a remaining workspace.
            if (tracker._workspaces.length > 1) {
                const last = tracker._workspaces.at(-1);
                const unused = last.active ? tracker._workspaces.at(-2) : last;
                global.workspace_manager.remove_workspace(unused, global.get_current_time());
                return GLib.SOURCE_CONTINUE;
            }
            tracker._checkWorkspacesId = 0;
            return GLib.SOURCE_REMOVE;
        }

        if (leftReserved || (leftHasMembers && window?.get_workspace() === left)) {
            const manager = global.workspace_manager;
            left = manager.append_new_workspace(false, global.get_current_time());
            manager.reorder_workspace(left, 0);
            // A reorder listener can stick or close the window that caused
            // the prepend. Recheck before treating the new edge as occupied.
            if (window && (window.is_on_all_workspaces() || !window.get_compositor_private()))
                return GLib.SOURCE_CONTINUE;
        } else if (!reserved && left.active) {
            return original.call(tracker);
        }

        if (reserved) {
            // Shell already scans real windows and protects the active workspace.
            // Let it see launches as occupied in that same synchronous check.
            reserved.set(left, null);
            for (const workspace of reserved.keys()) {
                // A reorder listener may have changed the marker.
                reserved.set(workspace, workspace._lastRemovedWindow);
                workspace._lastRemovedWindow = protectedWorkspace;
            }
            try {
                return original.call(tracker);
            } finally {
                for (const [workspace, previous] of reserved) {
                    if (workspace._lastRemovedWindow === protectedWorkspace)
                        workspace._lastRemovedWindow = previous;
                }
            }
        }

        const previous = left._lastRemovedWindow;
        left._lastRemovedWindow = protectedWorkspace;
        try {
            return original.call(tracker);
        } finally {
            if (left._lastRemovedWindow === protectedWorkspace)
                left._lastRemovedWindow = previous;
        }
    }

    _queueFreshCheck(disabling = false) {
        const tracker = Main.wm._workspaceTracker;
        const laters = global.compositor.get_laters();
        // Shell binds the method when it queues a check. Replace any stale callback.
        if (tracker._checkWorkspacesId) {
            laters.remove(tracker._checkWorkspacesId);
            tracker._checkWorkspacesId = 0;
        }
        if (disabling) {
            const animation = Main.wm._workspaceAnimation;
            const switching = () => animation?._switchData || overviewSwipeActive();
            if (switching()) {
                // Keep Shell's one pending later through release and easing.
                // Re-enabling can replace it using the same tracker-owned ID.
                const check = tracker._checkWorkspaces.bind(tracker);
                tracker._checkWorkspacesId = laters.add(Meta.LaterType.BEFORE_REDRAW,
                    () => switching() ? GLib.SOURCE_CONTINUE : check());
                return;
            }
        }
        tracker._queueCheckWorkspaces();
    }

    disable() {
        if (this._stopWatchingLogin) {
            this._stopWatchingLogin();
            this._stopWatchingLogin = null;
            return;
        }

        this._signals.destroy();
        this._signals = null;
        this._deferredCheck = false;
        this._launches.destroy();
        this._launches = null;
        global.workspace_manager.disconnect(this._reordered);
        this._hooks.clear();
        this._hooks = null;
        this._queueFreshCheck(true);
    }
}
