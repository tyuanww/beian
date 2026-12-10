"use client"

import * as React from "react"
import { cn } from "./utils"
import * as ProgressPrimitive from "@radix-ui/react-progress"

function Progress({
  className,
  value,
  max = 100,
  ...props
}: React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root>) {
  const limit = Number.isFinite(max) && max > 0 ? max : 100
  const progress = value != null && value >= 0 && value <= limit ? value : null
  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      value={progress}
      max={limit}
      className={cn(
        "relative h-2 w-full overflow-hidden rounded-full bg-primary/20",
        className
      )}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className="h-full w-full flex-1 bg-primary transition-all"
        style={{ transform: `translateX(-${100 - (100 * (progress ?? 0) / limit)}%)` }}
      />
    </ProgressPrimitive.Root>
  )
}

export { Progress }
