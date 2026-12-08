import math
from typing import Optional
from app.models.schemas import Point, VirtualZone, ZoneEvent


def _dist_point_to_segment(pt: Point, a: Point, b: Point) -> float:
    dx = b.x - a.x
    dy = b.y - a.y
    l2 = dx * dx + dy * dy
    if l2 <= 1e-12:
        return math.hypot(pt.x - a.x, pt.y - a.y)
    t = max(0.0, min(1.0, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / l2))
    proj_x = a.x + t * dx
    proj_y = a.y + t * dy
    return math.hypot(pt.x - proj_x, pt.y - proj_y)


def is_point_in_polygon(pt: Point, poly: list[Point], buffer_margin: float = 0.0) -> bool:
    """
    Ray-casting algorithm to determine if a normalized 2D point is inside a polygon.
    Supports an optional positive buffer_margin for boundary hysteresis.
    """
    if len(poly) < 3:
        return False

    inside = False
    n = len(poly)
    x, y = pt.x, pt.y

    j = n - 1
    for i in range(n):
        xi, yi = poly[i].x, poly[i].y
        xj, yj = poly[j].x, poly[j].y

        intersect = ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi + 1e-12) + xi)
        if intersect:
            inside = not inside
        j = i

    if inside or buffer_margin <= 0.0:
        return inside

    for i in range(n):
        if _dist_point_to_segment(pt, poly[i], poly[(i + 1) % n]) <= buffer_margin:
            return True
    return False


def ccw(a: Point, b: Point, c: Point) -> bool:
    return (c.y - a.y) * (b.x - a.x) > (b.y - a.y) * (c.x - a.x)


def do_line_segments_intersect(p1: Point, p2: Point, p3: Point, p4: Point) -> bool:
    """
    Returns True if line segment (p1, p2) intersects with line segment (p3, p4).
    """
    if math.hypot(p2.x - p1.x, p2.y - p1.y) < 1e-9:
        return False
    return (ccw(p1, p3, p4) != ccw(p2, p3, p4)) and (ccw(p1, p2, p3) != ccw(p1, p2, p4))


def matches_crossing_direction(
    p_prev: Point,
    p_curr: Point,
    line_start: Point,
    line_end: Point,
    direction: Optional[str],
) -> bool:
    if not direction or direction == "any":
        return True

    dx = p_curr.x - p_prev.x
    dy = p_curr.y - p_prev.y

    if direction == "left_to_right":
        return dx > 0.005
    if direction == "right_to_left":
        return dx < -0.005
    if direction == "inbound":
        # Crosses toward bottom of screen
        return dy > 0.005
    if direction == "outbound":
        # Crosses toward top of screen
        return dy < -0.005

    return True


def _normalize_class_aliases(cls_name: str) -> set[str]:
    low = (cls_name or "").strip().lower()
    if low in ("person", "pedestrian"):
        return {"person", "pedestrian"}
    if low in ("two-wheeler", "motorcycle", "bicycle"):
        return {"two-wheeler", "motorcycle", "bicycle"}
    if low in ("auto-rickshaw", "three-wheeler"):
        return {"auto-rickshaw", "three-wheeler"}
    if low in ("truck/bus", "truck", "bus"):
        return {"truck/bus", "truck", "bus"}
    return {low} if low else set()


def _is_human_class(cls_name: str) -> bool:
    return (cls_name or "").strip().lower() in ("person", "pedestrian")


class ZoneBreachMonitor:
    """
    Surveillance Virtual Zone Monitor with:
    - Footpoint evaluation using real persisted previous footpoints per track
    - Consecutive frame debounce (N frames inside/outside) with entry & exit emission
    - Strict human-only loitering dwell tracking
    - Decoupled rule cooldowns (entry, exit, loiter, tripwire breach)
    """
    def __init__(
        self,
        cooldown_seconds: float = 6.0,
        dwell_threshold_seconds: float = 5.0,
        debounce_frames: int = 1,
    ):
        self.zones: list[VirtualZone] = []
        self.cooldown_seconds = cooldown_seconds
        self.dwell_threshold_seconds = dwell_threshold_seconds
        self.debounce_frames = max(1, debounce_frames)
        # Key: (track_id, zone_id) -> state dict
        self.track_states: dict[tuple[int, str], dict] = {}
        # Key: track_id -> previous ground footpoint
        self.prev_footpoints: dict[int, Point] = {}

    def set_zones(self, zones: list[VirtualZone]):
        self.zones = [z for z in zones if z.enabled]
        valid_zone_ids = {z.id for z in self.zones}
        for k in [k for k in self.track_states if k[1] not in valid_zone_ids]:
            del self.track_states[k]

    def update(
        self,
        tracks: list,
        current_time_sec: float,
    ) -> list[ZoneEvent]:
        events: list[ZoneEvent] = []
        active_track_ids = set()

        for track in tracks:
            t_id = track.id if hasattr(track, "id") else track["id"]
            t_class = track.class_name if hasattr(track, "class_name") else track.get("class", "unknown")
            bbox = track.bbox if hasattr(track, "bbox") else track["bbox"]
            velocity = float(getattr(track, "velocity", 0.0) or 0.0)
            active_track_ids.add(t_id)

            # Footpoint evaluation (bottom-center of bounding box)
            if hasattr(track, "footpoint") and track.footpoint:
                curr_pt = track.footpoint
            else:
                curr_pt = Point(
                    x=bbox.x + bbox.width / 2.0,
                    y=bbox.y + bbox.height,
                )

            prev_pt = self.prev_footpoints.get(t_id)

            track_aliases = _normalize_class_aliases(t_class)
            is_human = _is_human_class(t_class)

            for zone in self.zones:
                if zone.alertOnClasses:
                    allowed = set()
                    for cls_entry in zone.alertOnClasses:
                        allowed.update(_normalize_class_aliases(cls_entry))
                    if not (track_aliases & allowed):
                        continue

                state_key = (t_id, zone.id)
                state = self.track_states.get(
                    state_key,
                    {
                        "inside": False,
                        "inside_count": 0,
                        "outside_count": 0,
                        "first_entered": 0.0,
                        "last_entry_alert": -9999.0,
                        "last_exit_alert": -9999.0,
                        "last_loiter_alert": -9999.0,
                        "last_line_alert": -9999.0,
                        "loiter_alerted": False,
                    },
                )

                if zone.type == "polygon":
                    raw_inside = is_point_in_polygon(
                        curr_pt,
                        zone.points,
                        buffer_margin=0.01 if state["inside"] else 0.0,
                    )

                    if raw_inside:
                        state["inside_count"] += 1
                        state["outside_count"] = 0
                    else:
                        state["outside_count"] += 1
                        state["inside_count"] = 0

                    # Debounced state transition: entry
                    if not state["inside"] and state["inside_count"] >= self.debounce_frames:
                        state["inside"] = True
                        state["first_entered"] = current_time_sec
                        state["loiter_alerted"] = False

                        if current_time_sec - state["last_entry_alert"] > self.cooldown_seconds:
                            state["last_entry_alert"] = current_time_sec
                            events.append(
                                ZoneEvent(
                                    id=f"evt-{t_id}-{zone.id}-{int(current_time_sec * 1000)}",
                                    zoneId=zone.id,
                                    zoneName=zone.name,
                                    eventType="entry",
                                    objectId=t_id,
                                    objectClass=t_class,
                                    timestamp=int(current_time_sec * 1000),
                                    riskScore=75 if is_human or "truck" in t_class else 60,
                                    details=f"Intrusion detected into restricted sector '{zone.name}' by {t_class} (ID #{t_id})",
                                )
                            )

                    elif state["inside"]:
                        dwell_thr = (
                            float(zone.dwellThresholdSec)
                            if getattr(zone, "dwellThresholdSec", None) is not None
                            else self.dwell_threshold_seconds
                        )
                        dwell_time = current_time_sec - state["first_entered"]
                        if (
                            is_human
                            and velocity <= 120.0
                            and dwell_time >= dwell_thr
                            and not state["loiter_alerted"]
                            and current_time_sec - state["last_loiter_alert"] > self.cooldown_seconds
                        ):
                            state["loiter_alerted"] = True
                            state["last_loiter_alert"] = current_time_sec
                            events.append(
                                ZoneEvent(
                                    id=f"evt-loiter-{t_id}-{zone.id}-{int(current_time_sec * 1000)}",
                                    zoneId=zone.id,
                                    zoneName=zone.name,
                                    eventType="loiter",
                                    objectId=t_id,
                                    objectClass=t_class,
                                    timestamp=int(current_time_sec * 1000),
                                    riskScore=85,
                                    details=f"Prolonged loitering ({int(dwell_time)}s) in sector '{zone.name}' by {t_class} (ID #{t_id})",
                                )
                            )

                        # Debounced exit
                        if state["outside_count"] >= self.debounce_frames:
                            state["inside"] = False
                            state["loiter_alerted"] = False
                            if current_time_sec - state["last_exit_alert"] > self.cooldown_seconds:
                                state["last_exit_alert"] = current_time_sec
                                events.append(
                                    ZoneEvent(
                                        id=f"evt-exit-{t_id}-{zone.id}-{int(current_time_sec * 1000)}",
                                        zoneId=zone.id,
                                        zoneName=zone.name,
                                        eventType="exit",
                                        objectId=t_id,
                                        objectClass=t_class,
                                        timestamp=int(current_time_sec * 1000),
                                        riskScore=25,
                                        details=f"Track {t_class} (ID #{t_id}) exited restricted sector '{zone.name}'",
                                    )
                                )

                elif zone.type == "line" and len(zone.points) >= 2 and prev_pt is not None:
                    p1 = zone.points[0]
                    p2 = zone.points[1]
                    if do_line_segments_intersect(prev_pt, curr_pt, p1, p2):
                        if matches_crossing_direction(prev_pt, curr_pt, p1, p2, zone.direction):
                            if current_time_sec - state["last_line_alert"] > self.cooldown_seconds:
                                state["last_line_alert"] = current_time_sec
                                events.append(
                                    ZoneEvent(
                                        id=f"evt-line-{t_id}-{zone.id}-{int(current_time_sec * 1000)}",
                                        zoneId=zone.id,
                                        zoneName=zone.name,
                                        eventType="breach",
                                        objectId=t_id,
                                        objectClass=t_class,
                                        timestamp=int(current_time_sec * 1000),
                                        riskScore=80,
                                        details=f"Virtual fence perimeter line '{zone.name}' breached by {t_class} (ID #{t_id})",
                                    )
                                )

                self.track_states[state_key] = state

            self.prev_footpoints[t_id] = curr_pt

        # Prune stale tracks
        stale_keys = [k for k in self.track_states.keys() if k[0] not in active_track_ids]
        for k in stale_keys:
            del self.track_states[k]
        for tid in [k for k in self.prev_footpoints.keys() if k not in active_track_ids]:
            del self.prev_footpoints[tid]

        return events
