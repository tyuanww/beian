import type { ComponentPropsWithoutRef } from "react";

// The shadcn Alert slots, styled with the application's existing CSS.
export function InlineAlert({ children, role = "note" }: Pick<ComponentPropsWithoutRef<"div">, "children" | "role">) {
  return (
    <div className="inline-alert" data-slot="alert" role={role}>
      <span data-slot="alert-title">{children}</span>
    </div>
  );
}
