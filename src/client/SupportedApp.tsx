import "@mantine/core/styles.css";
import "@blocknote/core/fonts/inter.css";
import "@blocknote/mantine/style.css";
import { localStorageColorSchemeManager, MantineProvider } from "@mantine/core";
import { App } from "./App";
import { LIVE_EDITOR_PATH } from "../shared/plugin-contracts";
import { LiveDocument } from "./LiveDocument";
import "./styles.css";
import "./editor-colors.css";

export default function SupportedApp() {
  return (
    <MantineProvider
      defaultColorScheme="auto"
      colorSchemeManager={localStorageColorSchemeManager({ key: "notes:color-scheme" })}
    >
      {window.location.pathname === LIVE_EDITOR_PATH ? <LiveDocument /> : <App />}
    </MantineProvider>
  );
}
