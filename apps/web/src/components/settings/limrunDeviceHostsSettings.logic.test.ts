import { expect, it } from "vite-plus/test";

import { newLimrunDeviceHost, updateLimrunDeviceHosts } from "./limrunDeviceHostsSettings.logic";

it("adds a Limrun host with its key and keeps each environment's own key on later saves", () => {
  const added = { ...newLimrunDeviceHost("limrun"), apiKey: "lim_test_key" };
  expect(updateLimrunDeviceHosts([], added, false)).toEqual([added]);

  const edited = { ...newLimrunDeviceHost("limrun"), label: "Renamed", apiKey: "redacted" };
  expect(updateLimrunDeviceHosts([added], edited, false, true)).toEqual([
    { ...edited, apiKey: "lim_test_key" },
  ]);
  expect(updateLimrunDeviceHosts([], edited, false, true)).toEqual([{ ...edited, apiKey: "" }]);
  expect(updateLimrunDeviceHosts([added], added, true)).toEqual([]);
});
