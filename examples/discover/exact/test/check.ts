import narrow from "narrow";

export default function check() {
  const catalog = [{ name: "sync" }, { name: "sync_status" }, { name: "async_send" }];
  const match = narrow("sync", catalog);
  return match.length === 1 && match[0].name === "sync"
    && narrow("sy", catalog).length === 3 && narrow("", catalog).length === 3;
}
