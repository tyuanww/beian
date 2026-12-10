import { forwardRef, type ComponentPropsWithoutRef, type ReactNode, type RefObject } from "react";
import { Alert as ShadcnAlert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge as ShadcnBadge } from "../ui/badge";
import { Button as ShadcnButton } from "../ui/button";
import { Dialog as ShadcnDialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Progress } from "../ui/progress";

type ButtonProps = Omit<ComponentPropsWithoutRef<typeof ShadcnButton>, "asChild"> & { busy?: boolean; compact?: boolean };

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "outline", compact, busy, disabled, type = "button", ...props }, ref,
) {
  return <ShadcnButton ref={ref} variant={variant} size={compact ? "sm" : "lg"} type={type}
    aria-busy={busy || undefined} disabled={disabled || busy} {...props} />;
});

export function LinkButton({ href, variant = "outline", compact, label, children }: {
  href: string;
  variant?: ButtonProps["variant"];
  compact?: boolean;
  label?: string;
  children: ReactNode;
}) {
  return <ShadcnButton asChild variant={variant} size={compact ? "sm" : "lg"}>
    <a aria-label={label} href={href}>{children}</a>
  </ShadcnButton>;
}

type StatusTone = "neutral" | "active" | "success" | "warning" | "error";

export function Badge({ tone = "neutral", children }: { tone?: StatusTone; children: ReactNode }) {
  return <ShadcnBadge variant="secondary" data-tone={tone}>{children}</ShadcnBadge>;
}

export function Alert({ tone = "active", title, children, action }: {
  tone?: StatusTone;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return <ShadcnAlert variant={tone === "error" ? "destructive" : "default"} data-tone={tone}
    role={tone === "error" || tone === "warning" ? "alert" : "note"}
    className={action ? "compression-alert-with-action" : undefined}>
    <div className="compression-alert-content">
      <AlertTitle>{title}</AlertTitle>
      {children ? <AlertDescription>{children}</AlertDescription> : null}
    </div>
    {action}
  </ShadcnAlert>;
}

export function UploadProgress({ percent, failed }: { percent: number; failed: boolean }) {
  return <div className="compression-progress" data-failed={failed || undefined}>
    <span>{percent}% 已上传</span>
    <Progress value={percent} aria-label="上传进度" />
  </div>;
}

export function Dialog({ title, description, onClose, children, footer, wide, opener, fallbackFocus }: {
  title: string;
  description: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
  wide?: boolean;
  opener: RefObject<HTMLButtonElement>;
  fallbackFocus: RefObject<HTMLHeadingElement>;
}) {
  return <ShadcnDialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="compression-dialog" data-wide={wide || undefined} onCloseAutoFocus={event => {
      event.preventDefault();
      const trigger = opener.current;
      if (trigger?.isConnected && !trigger.disabled) trigger.focus();
      else fallbackFocus.current?.focus();
    }}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      {children}
      <DialogFooter>{footer}</DialogFooter>
    </DialogContent>
  </ShadcnDialog>;
}
