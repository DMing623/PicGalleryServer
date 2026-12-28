// SPDX-License-Identifier: MIT
/** 汇总注册所有 /api/v1 路由模块(导入即注册)。 */
import "./auth";
import "./albums";
import "./media";
import "./hd";
import "./admin";
import "./blocklist";
import "./notices";
import "./jobs";
import "./permissions";
import "./favorites";
import "./gate";
import "./shares";
import "./imagegen";
import "./prompts";
import "./similar";

export { dispatch } from "../router";
