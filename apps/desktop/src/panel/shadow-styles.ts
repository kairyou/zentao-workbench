import pageFindStyles from "@zentao-workbench/workbench/page-find.scss?inline";
import workbenchStyles from "@zentao-workbench/workbench/styles.scss?inline";
import themeStyles from "tdesign-react/dist/tdesign.css?inline";
import hostStyles from "./shared-panel.scss?inline";

export const sharedPanelStyles =
  `${themeStyles}\n${workbenchStyles}\n${pageFindStyles}\n${hostStyles}`.replace(
    /:root\b/g,
    ":host",
  );
