"use client";
import { useEffect, useRef, useState } from "react";
import { MotionConfig, animate, motion, useMotionValue, useTransform } from "framer-motion";

/**
 * The lamp room used by the sign-in page and the daily unlock: a dark room
 * with a floor lamp. Pulling its cord lights the room and reveals the card
 * (`children`); pulling again hides it. While the light is off the card is
 * inert (out of Tab order and the a11y tree); once lit, its first input gets
 * focus. `action` finishes the hint: "Pull the string to <action>".
 */
export function LampScene({ action, children }: { action: string; children: React.ReactNode }) {
  const [on, setOn] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    cardRef.current?.toggleAttribute("inert", !on);
  }, [on]);

  return (
    <MotionConfig reducedMotion="user">
      <div className="lamp-scene relative flex min-h-dvh flex-col overflow-hidden">
        <motion.div
          aria-hidden
          className="lamp-room-glow pointer-events-none absolute inset-0"
          initial={false}
          animate={{ opacity: on ? 1 : 0 }}
          transition={{ duration: 0.6 }}
        />

        <p className="lamp-hint app-safe-top relative px-6 pt-6 text-[11px] font-semibold uppercase tracking-[0.25em] sm:px-10">
          {on ? "Pull the string to turn the light off" : `Pull the string to ${action}`}
        </p>

        <main className="relative flex flex-1 flex-col items-center justify-center gap-14 px-6 pb-12 md:flex-row md:gap-36">
          <Lamp on={on} action={action} onToggle={() => setOn((v) => !v)} />

          <motion.div
            ref={cardRef}
            aria-hidden={!on}
            initial={false}
            animate={on ? { opacity: 1, filter: "blur(0px)", y: 0, scale: 1 } : { opacity: 0, filter: "blur(12px)", y: 12, scale: 0.97 }}
            transition={{ duration: on ? 0.55 : 0.3, delay: on ? 0.15 : 0, ease: [0.22, 1, 0.36, 1] }}
            onAnimationComplete={() => on && cardRef.current?.querySelector("input")?.focus()}
            className={"lamp-card w-full max-w-[360px] rounded-2xl p-7 " + (on ? "" : "pointer-events-none")}
          >
            {children}
          </motion.div>
        </main>
      </div>
    </MotionConfig>
  );
}

const PULL_TO_TOGGLE_PX = 24;
const CORD_REST_PX = 64;

/**
 * Floor lamp with a pull cord. Drag the knob any way (a pull down switches
 * the light), click it, or press Enter/Space on it.
 */
function Lamp({ on, action, onToggle }: { on: boolean; action: string; onToggle: () => void }) {
  // The knob moves freely; the cord is a line from the shade to the knob,
  // stretched and turned to follow it like a real rope.
  const knobX = useMotionValue(0);
  const knobY = useMotionValue(0);
  const cordLength = useTransform<number, number>([knobX, knobY], ([x, y]) => Math.hypot(x, CORD_REST_PX + y));
  const cordAngle = useTransform<number, number>(
    [knobX, knobY],
    ([x, y]) => (-Math.atan2(x, CORD_REST_PX + y) * 180) / Math.PI,
  );
  const dragEndedAt = useRef(0);

  return (
    <div className="relative h-[300px] w-[240px] shrink-0 md:h-[380px] md:w-[300px]">
      {/* Light: cone, floor pool, bulb. */}
      <motion.div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        initial={false}
        animate={{ opacity: on ? 1 : 0 }}
        transition={{ duration: on ? 0.35 : 0.25, ease: "easeOut" }}
      >
        <div className="lamp-cone absolute left-1/2 top-[18px] h-[calc(100%-30px)] w-[170%] -translate-x-1/2" />
        <div className="lamp-floor absolute bottom-[-8px] left-1/2 h-10 w-[150%] -translate-x-1/2" />
        <div className="lamp-bulb absolute left-1/2 top-[10px] h-[6px] w-[64px] -translate-x-1/2 rounded-b-full" />
      </motion.div>

      {/* Body: shade, pole, base. */}
      <div aria-hidden className="lamp-metal absolute left-1/2 top-0 h-[10px] w-[124px] -translate-x-1/2 rounded-full" />
      <div aria-hidden className="lamp-metal absolute bottom-[10px] left-1/2 top-[8px] w-[5px] -translate-x-1/2" />
      <div aria-hidden className="lamp-metal absolute bottom-0 left-1/2 h-[10px] w-[96px] -translate-x-1/2 rounded-full" />

      {/* Pull cord, hanging from the shade's right side. Zero-size anchor = the knot. */}
      <div className="absolute left-[calc(50%+40px)] top-[8px] h-0 w-0">
        <motion.div
          aria-hidden
          className="lamp-cord absolute left-0 top-0 w-px origin-top"
          style={{ height: cordLength, rotate: cordAngle }}
        />
        <motion.button
          type="button"
          aria-label={on ? "Turn the lamp off and hide the form" : `Turn the lamp on to ${action}`}
          aria-pressed={on}
          className="absolute left-[-22px] top-[60px] flex h-11 w-11 cursor-grab touch-none items-start justify-center pt-1 active:cursor-grabbing"
          style={{ x: knobX, y: knobY }}
          drag
          dragConstraints={{ left: -90, right: 90, top: -30, bottom: 110 }}
          dragElastic={0.2}
          dragMomentum={false}
          onDragEnd={(_, info) => {
            dragEndedAt.current = Date.now();
            // Side to side it swings a few times like a rope; the stretch springs back at once.
            animate(knobX, 0, { type: "spring", stiffness: 140, damping: 6, velocity: info.velocity.x });
            animate(knobY, 0, { type: "spring", stiffness: 600, damping: 30 });
            if (info.offset.y > PULL_TO_TOGGLE_PX) onToggle();
          }}
          onClick={() => {
            // A drag can end in a click on the same element; the drag already decided.
            if (Date.now() - dragEndedAt.current < 300) return;
            onToggle();
          }}
        >
          <span className="lamp-knob block h-[18px] w-[9px] rounded-full" />
        </motion.button>
      </div>
    </div>
  );
}
