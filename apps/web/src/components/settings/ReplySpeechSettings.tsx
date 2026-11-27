import {
  speechServiceAddressRefusal,
  type SpeechServiceAddressRefusal,
} from "@t3tools/shared/speechServiceAddress";
import { useGT } from "gt-react";
import { useRef, useState } from "react";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function ReplySpeechSettings() {
  const gt = useGT();
  const settings = useClientSettings();
  const [status, setStatus] = useState("");
  const [testing, setTesting] = useState(false);
  const available = Boolean(window.desktopBridge?.speakReply);
  const refusalCopy: Record<SpeechServiceAddressRefusal, string> = {
    incomplete: gt("Enter a full speech service address, such as {example}.", {
      example: "http://127.0.0.1:8011/say",
    }),
    unsupported: gt("Use an HTTP or HTTPS speech service address without credentials."),
    "not-local": gt("The speech service must be on this machine or your local network."),
  };
  // The desktop reads the saved address, so a test must wait for the last save to land.
  const pendingSave = useRef<Promise<void>>(Promise.resolve());
  const save = async (patch: Parameters<typeof updateClientSettings>[0]) => {
    const saving = updateClientSettings(patch);
    pendingSave.current = saving.then(
      () => undefined,
      () => undefined,
    );
    try {
      await saving;
      setStatus("");
    } catch {
      setStatus(gt("Could not save the speech setting. Please try again."));
    }
  };
  return (
    <SettingsSection id="reply-speech" title={gt("Read replies aloud")}>
      <SettingsRow
        title={gt("Read replies aloud")}
        description={
          available
            ? gt(
                "Send newly completed replies to your speech service while this app is open. Off by default; applies to this device.",
              )
            : gt("Available in the desktop application.")
        }
        control={
          <Switch
            aria-label={gt("Read replies aloud")}
            checked={settings.readRepliesAloud}
            disabled={!available || !settings.speechServiceAddress.trim()}
            onCheckedChange={(checked) => void save({ readRepliesAloud: Boolean(checked) })}
          />
        }
      />
      <SettingsRow
        title={gt("Speech service address")}
        description={gt(
          "Full address, including port and /say. Uses your existing speaker queue; no voice engine is installed by this setting.",
        )}
        control={
          <DraftInput
            aria-label={gt("Speech service address")}
            className="w-80 max-w-full"
            value={settings.speechServiceAddress}
            disabled={!available}
            onCommit={(value) => {
              const address = value.trim();
              const refusal = address.length > 0 ? speechServiceAddressRefusal(address) : null;
              if (refusal !== null) {
                setStatus(refusalCopy[refusal]);
                return;
              }
              void save({ speechServiceAddress: address, readRepliesAloud: false });
            }}
          />
        }
      />
      <SettingsRow
        title={gt("Test speech")}
        description={
          <span role="status">
            {status ||
              gt(
                "Sends one test sentence to the saved address. Your service controls the voice and playback.",
              )}
          </span>
        }
        control={
          <Button
            disabled={!available || testing || !settings.speechServiceAddress.trim()}
            onClick={async () => {
              setTesting(true);
              try {
                await pendingSave.current;
                await window.desktopBridge!.speakReply!({
                  text: "",
                  source: "t3code",
                  session: "t3code-speech-test",
                  test: true,
                });
                setStatus(gt("Test sentence queued. Listen for it from your speech service."));
              } catch {
                setStatus(
                  gt(
                    "Speech was not confirmed. Check that the service is running and the address is correct.",
                  ),
                );
              }
              setTesting(false);
            }}
          >
            {testing ? gt("Testing…") : gt("Test speech")}
          </Button>
        }
      />
    </SettingsSection>
  );
}
