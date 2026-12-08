import QRCode from "qrcode";
import { loadConfig, loadDotEnvIfPresent } from "../config.js";
import { checkBiliAuth, generateQrLogin, loadBiliAuth, pollQrLogin, saveBiliAuth } from "../gateway/auth.js";

async function main(): Promise<void> {
  loadDotEnvIfPresent();
  let authFile = loadConfig().biliAuthFile;
  let check = false;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--check") check = true;
    else if (arg === "--auth-file") {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      authFile = value;
    } else throw new Error(`Unknown argument: ${arg}`);
  }

  if (check) {
    const result = await checkBiliAuth(loadBiliAuth(authFile));
    if (result.state === "valid") console.log(`valid：${result.uname ?? "未知昵称"}（UID: ${result.mid ?? "未知"}）`);
    else {
      if (result.state === "expired") console.error("expired：登录已过期，请重新执行 npm run bili:login");
      else if (result.state === "none") console.error("none：尚未登录，请执行 npm run bili:login");
      else console.error(`error：${result.message ?? "登录状态检查失败"}`);
      process.exitCode = 1;
    }
    return;
  }

  const { url, qrcodeKey } = await generateQrLogin();
  console.log(await QRCode.toString(url, { type: "terminal", small: true }));
  console.log(`二维码链接：${url}`);
  const deadline = Date.now() + 180_000;
  let previousStatus = "";
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(2_000, Math.max(0, deadline - Date.now()))));
    if (Date.now() >= deadline) break;
    const result = await pollQrLogin(qrcodeKey);
    if (result.status === "confirmed") {
      if (!result.credentials.SESSDATA.trim()) {
        console.error("登录验证失败：未取得 SESSDATA，原有凭据未被覆盖");
        process.exitCode = 1;
        return;
      }
      const verification = await checkBiliAuth(result.credentials);
      if (verification.state !== "valid") {
        console.error(`登录验证失败（${verification.state}）：${verification.message ?? "未知原因"}，原有凭据未被覆盖`);
        process.exitCode = 1;
        return;
      }
      saveBiliAuth(authFile, result.credentials);
      console.log(`登录成功：${verification.uname ?? "未知昵称"}（UID: ${verification.mid ?? "未知"}），凭据已保存至 ${authFile}`);
      return;
    }
    if (result.status !== previousStatus) {
      const messages = { waiting: "等待扫码", scanned: "已扫码，等待确认", expired: "二维码已过期，请重新执行 npm run bili:login" };
      console.log(messages[result.status]);
      previousStatus = result.status;
    }
    if (result.status === "expired") {
      process.exitCode = 1;
      return;
    }
  }
  console.error("等待扫码超时，请重新执行 npm run bili:login");
  process.exitCode = 1;
}

main().catch(error => {
  console.error(`B 站登录失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
