import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { LimrunDeviceHostConfig } from "@t3tools/contracts/device";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const decode = Schema.decodeUnknownOption(LimrunDeviceHostConfig);

export function LimrunDeviceHostEditor(props: {
  host: LimrunDeviceHostConfig;
  environmentId: EnvironmentId;
  busy: boolean;
  onSave: (host: LimrunDeviceHostConfig) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [draft, setDraft] = useState(props.host);
  const [key, setKey] = useState<SettingsSecretValue | undefined>(undefined);
  const [validKey, setValidKey] = useState(true);
  const sources = useSecretSources(props.environmentId);
  const next = {
    ...draft,
    label: draft.label.trim(),
    region: draft.region.trim(),
    apiKey: key ?? props.host.apiKey,
  };
  const savedKey =
    key === undefined && typeof props.host.apiKey === "string" && props.host.apiKey !== "";
  const valid = validKey && Option.isSome(decode(next));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Limrun devices</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Run iOS simulators and Android emulators in Limrun. Each one bills your Limrun account
              until you shut it down or a limit below ends it.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="block space-y-1 text-sm">
            <T>Name</T>
            <Input
              value={draft.label}
              onChange={(e) => setDraft({ ...draft, label: e.target.value })}
              disabled={props.busy}
            />
          </label>
          <div className="space-y-1 text-sm">
            <label htmlFor="limrun-key">
              <T>API key</T>
            </label>
            <SecretSourceInput
              id="limrun-key"
              sources={sources}
              configured={savedKey}
              value={key ?? (isSecretReference(props.host.apiKey) ? props.host.apiKey : "")}
              onValidityChange={setValidKey}
              onSecretChange={(value) => setKey(value ?? "")}
              onChange={(e) => setKey(e.target.value || undefined)}
              disabled={props.busy}
              placeholder={gt`LIMRUN_API_KEY on the server`}
            />
            {savedKey ? (
              <Button variant="ghost" size="sm" onClick={() => setKey("")} disabled={props.busy}>
                <T>Clear saved key</T>
              </Button>
            ) : null}
          </div>
          <label className="block space-y-1 text-sm">
            <T>Region</T>
            <Input
              value={draft.region}
              placeholder={gt`Automatic`}
              onChange={(e) => setDraft({ ...draft, region: e.target.value })}
              disabled={props.busy}
            />
          </label>
          {(
            [
              {
                field: "maxConcurrentSessions",
                label: msg("Maximum concurrent devices"),
                min: 1,
                max: 20,
              },
              {
                field: "maxSessionMinutes",
                label: msg("Maximum duration (minutes)"),
                min: 5,
                max: 240,
              },
              { field: "idleMinutes", label: msg("Idle timeout (minutes)"), min: 1, max: 60 },
            ] as const
          ).map(({ field, label, min, max }) => (
            <label key={field} className="block space-y-1 text-sm">
              {m(label)}
              <Input
                type="number"
                min={min}
                max={max}
                value={draft[field]}
                onChange={(e) => setDraft({ ...draft, [field]: Number(e.target.value) })}
                disabled={props.busy}
              />
            </label>
          ))}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose} disabled={props.busy}>
            <T>Cancel</T>
          </Button>
          <Button disabled={!valid || props.busy} onClick={() => props.onSave(next)}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
