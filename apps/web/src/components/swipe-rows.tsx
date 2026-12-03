import {
  SwipeableList,
  type SwipeableListClassNames,
  type SwipeableListItem,
  type SwipeableListValue,
} from "@folio/ui";
import { SPRING_LAYOUT } from "@folio/ui/lib/ease";
import { motion, useReducedMotion } from "motion/react";
import { useRef, useState } from "react";

// SwipeableList's default; the inset below must match the width the open side reveals.
const ACTION_WIDTH = 56;
// A press that travelled this far was a swipe, not a tap on what it started on.
const TAP_SLOP_PX = 8;

// beUI's swipeable rows, for flat rows that carry their content right up to the edge. The surface
// slides aside to reveal the actions; on a card that reads as the card moving, but a flat row's
// leading logo and amount would be cut off at the frame. While a side is open, the content is inset
// by the revealed width, so it stays whole (truncating where it must) beside the actions.
export function SwipeRows({
  items,
  classNames,
}: {
  items: SwipeableListItem[];
  classNames?: SwipeableListClassNames;
}) {
  const [open, setOpen] = useState<SwipeableListValue | null>(null);
  const reduce = useReducedMotion() ?? false;
  const pressX = useRef<number | null>(null);
  const insetOf = (item: SwipeableListItem) => {
    if (open?.id !== item.id) return { left: 0, right: 0 };
    const width = (open.side === "left" ? item.leftActions : item.rightActions)?.length ?? 0;
    return open.side === "left"
      ? { left: 0, right: width * ACTION_WIDTH }
      : { left: width * ACTION_WIDTH, right: 0 };
  };
  return (
    <SwipeableList
      items={items}
      classNames={classNames}
      actionWidth={ACTION_WIDTH}
      value={open}
      onValueChange={setOpen}
      renderItem={(item) => {
        const inset = insetOf(item);
        return (
          <motion.div
            data-slot="swipe-row-content"
            className="flex w-full min-w-0 items-center"
            initial={false}
            animate={{ paddingLeft: inset.left, paddingRight: inset.right }}
            transition={reduce ? { duration: 0 } : SPRING_LAYOUT}
            onPointerDownCapture={(e) => {
              pressX.current = e.clientX;
            }}
            // The release after a swipe lands as a click on whatever the press started on (a
            // name opened for renaming, a detail popover); a swipe is not that tap.
            onClickCapture={(e) => {
              const start = pressX.current;
              pressX.current = null;
              if (start != null && Math.abs(e.clientX - start) > TAP_SLOP_PX) {
                e.preventDefault();
                e.stopPropagation();
              }
            }}
          >
            {item.content}
          </motion.div>
        );
      }}
    />
  );
}
