import svgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import {configureCardSvgRenderer} from "./src/event-cards.mjs";
import worker from "./worker.mjs";

configureCardSvgRenderer(svgWasm);
export default worker;
