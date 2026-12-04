import { Popover as Primitive } from "@base-ui/react/popover";

export const Popover = Primitive.Root;
export const PopoverTrigger = Primitive.Trigger;

export function PopoverPopup(props: Primitive.Popup.Props) {
  return (
    <Primitive.Portal>
      <Primitive.Positioner
        align="start"
        sideOffset={4}
        className="z-[130] max-h-(--available-height) max-w-(--available-width)"
      >
        <Primitive.Popup
          className="dropdown-glass relative max-h-(--available-height) overflow-y-auto origin-(--transform-origin) rounded-xl text-popover-foreground outline-none shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)] [-webkit-app-region:no-drag]"
          data-slot="popover-popup"
          {...props}
        />
      </Primitive.Positioner>
    </Primitive.Portal>
  );
}
