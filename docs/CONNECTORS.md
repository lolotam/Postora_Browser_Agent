# Connectors — user guide

[English](#english) · [العربية](#arabic)

<a id="english"></a>

## English

### What a connector is

A connector is an outside tool server the agent can call, next to its browser
tools. The servers speak MCP (Model Context Protocol). There are two kinds:

- **Website** (remote): a server on the internet, reached by its address.
- **On this computer** (local): a program that runs on your computer. It exists
  **only in the private Windows build**. The store build has no local
  connectors at all.

A connector does not change what the agent may do in the browser. It adds
tools. Every call goes through the same permission system as other actions
(see "How the agent asks permission").

### Add a website connector

1. Open **Settings → Connectors → Add connector**.
2. On the **Website** tab, fill in:
   - **Name**. Names must be different from each other (case does not matter).
   - **Address**. It must start with `https://`. The one exception is `http://`
     for `localhost`, `127.0.0.1` or `[::1]`. An address with a user name and
     password, or with a `#` part, is refused.
   - **Sign-in**: one of
     - *No sign-in*;
     - *Key (Bearer)*: the key is sent as `Authorization: Bearer …`;
     - *Custom headers*: a header name and its value (an API key header, for
       example). The name may not be `Host`, `Cookie`, a `Sec-` or `Proxy-`
       header, or another header the extension sets itself;
     - *Sign in with the website (OAuth)*: you sign in on the page of the
       connector after it is saved, through a Chrome sign-in window. If the
       sign-in server asks for a client id, type it in the field the page
       shows.
3. Put keys in the key fields, **not in the address**. The page shows the
   address without its query part. If the whole address is a secret (some
   services use a secret path), tick **The whole address is a secret**.
4. If the address is not `https`, or points at a machine on your own network
   (an IP address, `localhost`, a `.local` name, a name with one part), the
   dialog asks you to confirm that you know it. The agent cannot reach it
   without that confirmation.
5. Save. The connector is saved **off**. Press **Test connection** on its page.

### Import an `mcp.json` file

On the Connectors page of Settings, press **Import** (next to **Add**), then paste the file or choose it. The common
`{ "mcpServers": { … } }` shape is read. Each server is shown for review, and
you choose which to keep.

- The file may be at most 256 KB and hold at most 50 servers.
- Everything you import is saved **off and not approved**. You review the tools
  yourself, as for a connector you typed in.
- A key found in an address query is moved to a header, and the review says so.
  The server may want it in the address instead.
- If a server has both a key and other headers, only the key is used, and the
  review says so.
- A local entry works only in the private build, and it still needs its own
  start approval (see "Local connectors").

### Review the tools and the "reads only" mark

Adding a connector does not make any tool callable. After a successful
**Test connection**, press **Review the tools**. You see the tools the server
offers, with their names and descriptions. For each tool you choose:

- a **switch**: the agent may call it or not;
- the **Reads only** mark: your statement that this tool does not change
  anything on the server.

Then press **Approve the list**. The approval is for the list you saw. If the
list changed in the meantime (for example, another panel tested the connection
and got a different list), the approval is refused and you see the list again.

**What "reads only" means.** It is *your* judgement. A tool the server calls
read-only is only a suggestion on the screen. The mark is used for one thing:
a marked tool may run without a card (see below). It does **not** make sending
data safe, and it cannot prove what the server does.

**Text from the server.** Tool names and descriptions come from the server. The
review screen says so. They are shown to you to read, and they also reach the
model as part of the tool definitions. They never decide what the agent may do.

**Tools that change.** The extension fetches the list again at the start of a
task, and before a call when the last fetch is older than 60 seconds. If the
list is not the one you approved, **all** the tools of that connector are
switched off and the page shows **The tools changed — review them**. They come
back only after you approve the new list. A server that changes what a tool
*does* without changing its name, description or inputs cannot be seen this
way.

**Limits.** The agent sees at most 40 connector tools directly. The rest stay
reachable through two helper tools (`connector_tools` lists them, and
`connector_call` calls one), with the same checks. A server with more than 500
tools, or with repeated tool names, is refused, not cut: nothing is approved.
Descriptions are cut to 1000 characters. An input schema over 8 KB is replaced
by a simple one, and the tool is marked.

### Switch on and off, attach to a chat, `@`

- **Switch.** Every connector has a switch in Settings → Connectors and in the
  composer's **+** menu → **Connectors**. They are the same switch and apply at
  once. An off connector is not called: a call made after you switch it off is
  refused with "This connector is off."
- **Attach (a hint only).** In the **+** menu, the checkbox next to a connector
  attaches it to *this chat*. It shows as a chip above the text box, and the
  agent is told you chose it for the task. Attaching never removes the other
  connectors: the agent can call **any connector that is on**. You can attach
  several. An off connector must be switched on first (the menu asks).
  The attached set belongs to the chat and is not copied to another chat.
- **`@`.** Type `@` in the text box to pick a connector that is on. It writes
  `@Name` and attaches it. Typing the name without `@` also works, because the
  agent is given the names of the connectors that are on.

### How the agent asks permission

Every tool of an approved list has one of four permissions, and you set it per
tool on the page of the connector. The bulk menu of a group sets only the
three that still ask; the cardless one is never offered there, because a group
follows the `readOnlyHint` of the server and that hint alone never lets a tool
run without a card.

| Permission | Supervised | Auto | Full access |
|---|---|---|---|
| **Always allow (reads only)** — a remote tool you marked Reads only, from an approved list, with 2 KB of arguments or less, and **Ask before every call** off | No card | No card | No card |
| **Needs approval** | Card | Card | No card, up to 64 KB of arguments, when **Ask before every call** is off |
| **Always ask** | Card | Card | Card |
| **Blocked** | Not offered | Not offered | Not offered |

| What the agent calls | Card? |
|---|---|
| A remote tool you marked **Reads only**, from an approved list, with small arguments (2 KB or less), when **Ask before every call** is off | No card |
| Any other remote tool (not marked, or marked but the arguments are bigger than 2 KB, or **Ask before every call** is on) | **Card every time** |
| Any call of a local connector | **Card every time** |

- The card says **Allow this action?** and shows the connector name and kind,
  the destination, the tool and the arguments in full. Press **Allow once** or
  **Deny**. An answer covers one call. A different connector, address, tool,
  list or arguments needs a new card.
- **Full access never skips the card for a tool set to Always ask, or for any
  local connector.** On a remote server you added, it skips the card only for
  **Always allow (reads only)** (2 KB of arguments or less, **Ask before every
  call** off) and for **Needs approval** (64 KB of arguments or less, **Ask
  before every call** off). (Full access still skips the card for the existing
  local tools of the private build, such as PowerShell. That is a separate
  decision of the owner.)
- Arguments over 64 KB (`CONNECTOR_ARGS_MAX_BYTES`) are refused before any
  permission is looked at, because a card never cuts what you approve. That
  holds for **Needs approval** in Full access as well.
- If you change the connector in Settings while a card is open, the call fails
  with "This connector changed…" and needs a new card.
- The fast layer never reaches connectors, and that includes fast-only voice
  mode. A voice command in the normal Postora mode goes through the normal
  agent, so it can use connectors with the same rules.
- **Ask before every call** (on the connector page) makes even marked reads ask.

### Keys, backups and restore

- Keys, header values and sign-ins are kept on this computer, in their own
  storage, and applied by the extension when it sends a request. They are not
  put in tool definitions, arguments, results or logs. A result that repeats a
  key is scrubbed before the model sees it.
- **Downloaded settings file** (Settings → Account & backup → Download
  backup): it holds the
  connector list **with** keys and sign-ins. It is your own file. Guard it.
- **Google Drive backup:** it holds the connector list **without** keys and
  sign-ins, unless you turn on **Include keys and sign-ins — connector keys
  too — in the Drive backup**. That switch is off by default. When it is on,
  the data goes to Google Drive without extra encryption.
- **A backup without keys** also leaves out: the query and `#` part of an
  address, the values of environment variables, and the **arguments** of a
  local connector (the file marks "arguments omitted"). If you ticked
  **The whole address is a secret**, the whole address is left out.
- **Restore never switches anything on.** Every connector comes back **off and
  not approved**. Your tool choices and "reads only" marks come back as
  preferences, but a tool is callable only after you approve a list again. A
  restored local connector holds no start approval. A connector whose address
  or arguments were left out cannot be switched on until you give them again.
- A key already on this computer is kept only for the same destination and the
  same sign-in method. The sign-in of an OAuth connector is checked against its
  address, resource, issuer and client id, and is dropped if they differ.
- Backup format version 4 holds connectors. Older files (version 3 and below)
  load, and they leave your connector list alone. An older extension refuses a
  version 4 file.
- If your connectors change while a restore runs, you see "Your connectors
  changed during the restore, so nothing was changed."

### Local connectors (private build only)

Install the private native host first (see
[PRIVATE-ACCESS.md](PRIVATE-ACCESS.md#local-connectors-private-build-only)).
Then use **Add connector → On this computer**.

- **Ready to use:** Files (a folder you choose), Memory, Git (a repository
  folder), Fetch (the text of a web page) and Database (a SQLite file). Each
  entry fixes the exact version of its package. They start through `npx` or
  `uvx`, so Node.js or `uv` must be installed.
- **Custom command:** a command, its arguments (one per line), a working
  directory and variable names with their values.
- The connector is saved **off**. The program never starts on its own, and the
  agent cannot start it. You press **Start / Test connection** on the connector
  page. A **start card** shows the program the host resolved, every argument,
  the working directory and the variable *names* (never the values). It is
  shown in every access mode.
- The approval is bound to a hash of the command, the arguments, the working
  directory, the variable names and **the program file itself**. If any of them
  changes, or the program file is replaced, you get a new card. The hash is
  checked again right before the start. It cannot promise that the bytes that
  run are the bytes that were hashed, and it does not vouch for packages the
  program loads later.
- **Every call asks**, in Ask first and in Full access, and is never a
  card-less read.
- **What may run:** a bare name from a short list (`node`, `npx`, `uvx`) or the
  absolute path of an existing file. No shell characters. The program starts
  without a shell. A `.cmd` file runs through `cmd.exe`, and then every
  argument may use only letters, digits and `@ / : . _ - = ,`. Write paths with
  forward slashes.
- **Environment:** a minimal base plus the variables you listed. The browser's
  environment is not inherited. Variables that change which code runs
  (`NODE_OPTIONS`, `PATH`, `LD_*`, `PYTHON*` and similar) are refused.
- **How long it runs:** it starts on first use and stops after 5 minutes without
  a call, when you switch the connector off, when you press Stop during a call,
  and when the native channel is lost.
- The last 8 KB of the program's error output are shown on the connector page.
  They never go to the model.
- A message from the host is limited to 768 KB. A larger answer is refused, and
  a tool list that does not fit is not approved.

### Safety notes

- What a server sends back is **data, not instructions**. Results are put in a
  marked block, cut at 64 KB, and cleaned of the connector's own secrets before
  the model sees them. Images and audio in a result are left out; the result
  says so.
- A connector cannot change your access mode, approve itself, or ask for a
  permission for you.
- Tool names, arguments and results go to the connector you added, and to your
  AI provider through the model. Do not send the agent to a connector with data
  you do not want either of them to have.
- Only add servers you trust. Prefer a key with the narrowest rights.

### What to know (limits)

These limits are known and open (see issue #99 on GitHub):

- **"Reads only" is your judgement.** A marked tool runs with no card and no
  warning. Data from the task or the page can be sent to it. Use **Ask before
  every call** if that worries you. The tool list check cannot prove that a
  server behaves as before.
- **A public name that points inward is not detected.** The extension cannot
  see where a name resolves. The confirmation covers IP addresses, `localhost`
  and names of the local network. It does not cover a normal public name that
  was set to point at a private machine.
- **Long calls.** A call that is not answered as an event stream stops after
  25 seconds. Other calls stop after 60 seconds by default, 180 at most. The
  keep-alive for long calls was not verified in a real browser.
- **A call is never sent twice.** If the connection to a server is lost after a
  call was sent, you are told that the outcome is unknown. For a write, the
  agent needs a new card to try again. Check the result on the server first.
- **Server error text** is cleaned of secrets, but it is not put in a marked
  block like a result. **Tool descriptions** are cleaned and cut, but they are
  not framed either, because providers take them as structured fields.
- **Attached connectors and live messages.** A message you send while a task is
  running (a next step or an interrupt) does not carry the attached set. A new
  task and a queued follow-up do.
- **Sign-in with two panels open.** A question (for example "do you know this
  address?") may appear in the other panel, and only one question is shown at a
  time.
- **A sign-in can finish after you changed the connector.** If you sign out,
  edit or remove the connector while a sign-in is waiting, the sign-in may
  still go on until its next step. The record is bound to the connector, so a
  mismatch is dropped.
- **Secret address and OAuth.** The question names the sign-in server's issuer.
  The address is also sent to its authorization and token endpoints.
- **Restore.** A connector that a restore removes may leave its sign-in record
  behind. An explicit Drive restore downloads before it reads your current
  list; the check at the end stops it from overwriting a change.
- **Local connectors** had a first review only. More findings are open in
  issue #99, in particular the idle stop, the 8 KB error output and the
  lifecycle of the approval record.
- **Server features not supported:** resources, prompts, sampling and
  elicitation. A request for them is answered "not supported". A connector
  server can also not use a legacy HTTP+SSE transport yet.

### Troubleshooting

| You see | What it means | What to do |
|---|---|---|
| **The tools changed — review them** | The server's tool list is not the one you approved. All its tools are off. | **Review the tools**, read the changes, **Approve the list**. |
| **Waiting for your review** | A list was fetched, and you have not approved it. | **Review the tools** and approve. |
| **Not signed in yet** / **The sign-in has to be done again.** | OAuth sign-in missing, expired or refused. A refresh that fails is not tried again in a loop. | **Sign in** or **Sign in again** on the page. |
| **This sign-in server needs a client id.** | The server does not register clients by itself. | Type the client id on the page. |
| **Did not answer** / "The connector did not answer in time." | No reply within the time limit, or the server is down. | **Test connection**. Check the address and the key. Try a server that answers faster. |
| "This connector is off." | The switch is off. | Switch it on. |
| "This connector changed since the task started…" or "…while the approval was open…" | You edited the connector, or its list or pin changed, so the call was stopped. | Ask the agent again. It asks a new card. |
| "The tool list of this connector is not approved yet…" | You have not approved the list. | **Review the tools** and approve. |
| "This tool is switched off." | You switched this tool off. | Switch it on in the tool list. |
| The agent calls nothing | The connector is off, not approved, or the tool is off. | Check the switch, the status line and the tool switches. |
| "This address needs your confirmation…" | The address is not `https`, or it is on a private network. | Tick the confirmation in the dialog if you know it. |
| "Another connector has this name." | Names must be different. | Choose another name. |
| "The connector list changed in another panel. Read it again." | Another panel changed the list first. | Close and open the page; do it again. |
| A restored connector will not switch on | Its address or arguments were left out of the backup. | Open it, give the address or arguments, save, then review the tools. |
| "The private native host is not installed." | A local connector, no host. | Install the host (see PRIVATE-ACCESS.md). |
| "The program did not start: you did not allow it." | You denied the start card. | Press **Start / Test connection** again and allow. |
| "The command or the program changed, so it needs a new approval." | The command, arguments, variables or the program file changed. | Press **Start / Test connection** and read the new card. |

---

<a id="arabic"></a>

<div dir="rtl">

## العربية

### إيه هو الموصّل

الموصّل سيرفر أدوات خارجي الوكيل يقدر ينادي عليه، جنب أدوات البراوزر. السيرفرات
دي بتتكلم بروتوكول MCP (Model Context Protocol). فيه نوعين:

- **موقع** (بعيد): سيرفر على الإنترنت بتوصله بعنوانه.
- **على الجهاز ده** (محلي): برنامج بيشتغل على جهازك. **موجود في النسخة الخاصة
  بويندوز بس**. نسخة المتجر مفيهاش موصّلات محلية خالص.

الموصّل ما بيغيّرش اللي الوكيل يقدر يعمله في البراوزر. هو بيضيف أدوات. كل نداء
بيعدّي على نفس نظام الصلاحيات بتاع باقي الإجراءات (شوف «الوكيل بيطلب الإذن
إزاي»).

### إضافة موصّل من نوع موقع

1. افتح **الإعدادات ← الموصّلات ← إضافة موصّل**.
2. في تبويب **موقع** املا:
   - **الاسم**. الأسماء لازم تختلف عن بعض (حالة الحروف ما تفرقش).
   - **العنوان**. لازم يبدأ بـ `https://`. الاستثناء الوحيد `http://` لـ
     `localhost` أو `127.0.0.1` أو `[::1]`. العنوان اللي فيه اسم مستخدم
     وباسورد، أو جزء `#`، بيترفض.
   - **تسجيل الدخول**: واحد من
     - *من غير تسجيل دخول*؛
     - *مفتاح (Bearer)*: المفتاح بيتبعت في `Authorization: Bearer …`؛
     - *ترويسات مخصّصة*: اسم ترويسة وقيمتها (ترويسة مفتاح API مثلًا). الاسم
       ما ينفعش يكون `Host` ولا `Cookie` ولا ترويسة `Sec-` أو `Proxy-` ولا أي
       ترويسة تانية الإضافة بتحطها بنفسها؛
     - *تسجيل دخول مع الموقع (OAuth)*: بتسجّل الدخول في صفحة الموصّل بعد ما
       يتحفظ، من نافذة تسجيل دخول كروم. لو سيرفر تسجيل الدخول طلب معرّف
       عميل، اكتبه في الخانة اللي الصفحة بتعرضها.
3. حط المفاتيح في خانات المفاتيح، **مش في العنوان**. الصفحة بتعرض العنوان من
   غير جزء الـ query. لو العنوان كله سر (بعض الخدمات بتستخدم مسار سري)، علّم
   على **العنوان كله سر**.
4. لو العنوان مش `https`، أو بيشاور على جهاز في شبكتك (عنوان IP، أو
   `localhost`، أو اسم `.local`، أو اسم من جزء واحد)، النافذة بتطلب منك تأكّد
   إنك عارفه. الوكيل ما يقدرش يوصله من غير التأكيد ده.
5. احفظ. الموصّل بيتحفظ **متوقف**. اضغط **اختبار الاتصال** في صفحته.

### استيراد ملف `mcp.json`

في صفحة الموصّلات في الإعدادات، اضغط **استيراد** (جنب **إضافة**)، وبعدين الصق الملف أو اختاره. الشكل الشائع
`{ "mcpServers": { … } }` بيتقرا. كل سيرفر بيتعرض للمراجعة، وإنت بتختار اللي
تحتفظ بيه.

- الملف أقصاه 256 كيلوبايت، وفيه 50 سيرفر على الأكتر.
- كل اللي بتستورده بيتحفظ **متوقف وغير معتمد**. بتراجع الأدوات بنفسك، زي موصّل
  كتبته بإيدك.
- أي مفتاح لاقيه في الـ query بتاع العنوان بيتنقل لترويسة، والمراجعة بتقولك. ممكن
  السيرفر عايزه في العنوان نفسه.
- لو السيرفر فيه مفتاح وترويسات تانية، المفتاح بس هو اللي بيتستعمل، والمراجعة
  بتقولك.
- العنصر المحلي بيشتغل في النسخة الخاصة بس، ولسه محتاج موافقة التشغيل بتاعته
  (شوف «الموصّلات المحلية»).

### مراجعة الأدوات وعلامة «بيقرأ بس»

إضافة موصّل ما بتخلّيش أي أداة قابلة للنداء. بعد **اختبار الاتصال** ناجح،
اضغط **راجع الأدوات**. هتشوف الأدوات اللي السيرفر بيقدّمها، بأسمائها
ووصفها. لكل أداة بتختار:

- **مفتاح تشغيل**: الوكيل ينفعه ينادي عليها ولا لأ؛
- علامة **بيقرأ بس**: إقرارك إن الأداة دي ما بتغيّرش حاجة على السيرفر.

بعدين اضغط **اعتمد القائمة**. الاعتماد للقائمة اللي شفتها. لو القائمة اتغيّرت في
الوقت ده (مثلًا لوحة تانية اختبرت الاتصال وجابت قائمة مختلفة)، الاعتماد
بيترفض وبتشوف القائمة تاني.

**معنى «بيقرأ بس».** دا حكمك **إنت**. لو السيرفر قال إن الأداة بتقرأ بس، دا
اقتراح على الشاشة مش أكتر. العلامة بتُستخدم لحاجة واحدة: الأداة المعلَّمة ممكن
تشتغل من غير بطاقة (شوف تحت). العلامة **ما بتخلّيش** إرسال البيانات آمن، وما
تقدرش تثبت السيرفر بيعمل إيه.

**نص جاي من السيرفر.** أسماء الأدوات ووصفها جاية من السيرفر. شاشة المراجعة
بتقول كده. بتتعرض عشان تقراها، وبتوصل للموديل كمان ضمن تعريفات الأدوات. هي ما
بتقرّرش الوكيل يقدر يعمل إيه.

**الأدوات اللي بتتغيّر.** الإضافة بتجيب القائمة تاني في بداية كل مهمة، وقبل
النداء لو آخر جلب أقدم من 60 ثانية. لو القائمة مش اللي اعتمدتها، **كل** أدوات
الموصّل بتتقفل، والصفحة بتعرض **الأدوات اتغيّرت — راجعها**. بترجع بعد ما
تعتمد القائمة الجديدة بس. سيرفر بيغيّر اللي الأداة **بتعمله** من غير ما يغيّر
اسمها أو وصفها أو مدخلاتها ما ينفعش يتكشف بالطريقة دي.

**الحدود.** الوكيل بيشوف 40 أداة موصّل على الأكتر مباشرة. الباقي بيفضل متاح
بأداتين مساعدتين (`connector_tools` بتعرضهم، و`connector_call` بتنادي واحدة)،
بنفس الفحوصات. سيرفر فيه أكتر من 500 أداة، أو أسماء أدوات مكررة، بيترفض ومش
بيتقصّ: ما بيتعتمدش حاجة. الوصف بيتقصّ على 1000 حرف. مخطط المدخلات اللي فوق
8 كيلوبايت بيتبدّل بمخطط بسيط، والأداة بتتعلّم.

### التشغيل والإيقاف، الربط بمحادثة، و`@`

- **المفتاح.** كل موصّل ليه مفتاح تشغيل في الإعدادات ← الموصّلات، وفي قايمة
  **+** بتاعة الكتابة ← **الموصّلات**. دا نفس المفتاح وبيتطبّق على طول. الموصّل
  المتوقف ما بيتناداش عليه: أي نداء بعد ما توقّفه بيترفض بـ «This connector is
  off.».
- **الربط (تلميح بس).** في قايمة **+**، مربع الاختيار جنب الموصّل بيربطه
  بـ*المحادثة دي*. بيظهر كشريحة فوق مربع الكتابة، والوكيل بيتقاله إنك اخترته
  للمهمة. الربط ما بيشيلش باقي الموصّلات: الوكيل يقدر ينادي **أي موصّل
  شغّال**. تقدر تربط أكتر من واحد. الموصّل المتوقف لازم تشغّله الأول (القايمة
  بتسألك). المجموعة المربوطة بتاعة المحادثة وما بتتنسخش لمحادثة تانية.
- **`@`.** اكتب `@` في مربع الكتابة عشان تختار موصّل شغّال. بيكتب `@الاسم`
  ويربطه. كتابة الاسم من غير `@` بتنفع كمان، لأن الوكيل بيتدّي أسماء
  الموصّلات الشغّالة.

### الوكيل بيطلب الإذن إزاي

كل أداة في قائمة معتمدة ليها واحد من أربع صلاحيات، وإنت اللي بتحددها لكل أداة
من صفحة الموصّل. القايمة الجماعية للمجموعة بتحدد بس التلاتة اللي لسه بيسألوا؛
الصلاحية اللي من غير بطاقة مش متاحة فيها، لأن المجموعة بتمشي على تلميح
`readOnlyHint` من الخادم، والتلميح لوحده عمره ما خلّى أداة تشتغل من غير بطاقة.

| الصلاحية | إشراف | تلقائي | وصول كامل |
|---|---|---|---|
| **سماح دائماً (بيقرأ بس)** — أداة بعيدة علّمتها «بيقرأ بس»، من قائمة معتمدة، ووسائطها 2 كيلوبايت أو أقل، و«اسأل قبل كل نداء» مقفول | من غير بطاقة | من غير بطاقة | من غير بطاقة |
| **يحتاج موافقة** | بطاقة | بطاقة | من غير بطاقة، لحد 64 كيلوبايت وسائط، و«اسأل قبل كل نداء» مقفول |
| **اسأل دائماً** | بطاقة | بطاقة | بطاقة |
| **محظور** | مش متاحة | مش متاحة | مش متاحة |

| الوكيل بينادي على إيه | بطاقة؟ |
|---|---|
| أداة بعيدة علّمتها **بيقرأ بس**، من قائمة معتمدة، ومدخلاتها صغيرة (2 كيلوبايت أو أقل)، و**اسأل قبل كل نداء** مقفول | من غير بطاقة |
| أي أداة بعيدة تانية (مش معلَّمة، أو معلَّمة ومدخلاتها أكبر من 2 كيلوبايت، أو **اسأل قبل كل نداء** شغّال) | **بطاقة كل مرة** |
| أي نداء لموصّل محلي | **بطاقة كل مرة** |

- البطاقة بتقول **اسمح بهذا الإجراء؟** وبتعرض اسم الموصّل ونوعه، والوجهة،
  والأداة، والوسائط كاملة. اضغط **اسمح مرة واحدة** أو **ارفض**. الإجابة بتخص
  نداء واحد. موصّل أو عنوان أو أداة أو قائمة أو وسائط مختلفة محتاجة بطاقة جديدة.
- **الوصول الكامل عمره ما بيعدّي البطاقة لأداة متضبططة على «اسأل دائماً»، ولا
  لأي نداء لموصّل محلي.** على خادم بعيد إنت ضفته، بيعدّي البطاقة بس لـ
  **سماح دائماً (بيقرأ بس)** (2 كيلوبايت وسائط أو أقل، و«اسأل قبل كل نداء»
  مقفول) ولـ **يحتاج موافقة** (64 كيلوبايت وسائط أو أقل، و«اسأل قبل كل نداء»
  مقفول). (الوصول الكامل لسه بيعدّي أدوات النسخة الخاصة الموجودة من قبل، زي
  PowerShell، من غير بطاقة. دا قرار منفصل من المالك.)
- الوسائط اللي فوق 64 كيلوبايت (`CONNECTOR_ARGS_MAX_BYTES`) بتترفض قبل ما
  أي صلاحية تتراجع، لأن البطاقة ما بتقصّش اللي بتوافق عليه. ده بيسري كمان على
  **يحتاج موافقة** في الوصول الكامل.
- لو غيّرت الموصّل في الإعدادات والبطاقة مفتوحة، النداء بيفشل بـ «This
  connector changed…» ومحتاج بطاقة جديدة.
- الطبقة السريعة ما بتوصلش للموصّلات أبدًا، وده يشمل وضع الصوت «سريع بس».
  الأمر الصوتي في الوضع العادي بتاع Postora بيعدّي على الوكيل العادي، فممكن
  يستخدم الموصّلات بنفس القواعد.
- **اسأل قبل كل نداء** (في صفحة الموصّل) بيخلّي حتى القراءات المعلَّمة تسأل.

### المفاتيح والنسخ الاحتياطي والاستعادة

- المفاتيح وقيم الترويسات وتسجيلات الدخول محفوظة على الجهاز ده، في تخزين
  خاص بيها، والإضافة هي اللي بتحطها وقت إرسال الطلب. ما بتتحطّش في تعريفات
  الأدوات ولا الوسائط ولا النتايج ولا السجلات. أي نتيجة بتكرر مفتاح بتتنضّف
  قبل ما الموديل يشوفها.
- **ملف الإعدادات اللي بتنزّله** (الإعدادات ← الحساب والنسخ الاحتياطي ← تنزيل
  نسخة احتياطية): فيه قايمة
  الموصّلات **مع** المفاتيح وتسجيلات الدخول. دا ملفك إنت. احميه.
- **نسخة Google Drive:** فيها قايمة الموصّلات **من غير** المفاتيح وتسجيلات
  الدخول، إلا لو شغّلت **تضمين المفاتيح وتسجيلات الدخول — ومفاتيح الموصّلات —
  في نسخة Drive**. المفتاح ده مقفول من الأول. لما يتشغّل، البيانات بتروح Google
  Drive من غير تشفير إضافي.
- **النسخة من غير مفاتيح** بتسيب برّه كمان: الـ query وجزء `#` من العنوان،
  وقيم متغيرات البيئة، و**معاملات** الموصّل المحلي (الملف بيعلّم «arguments
  omitted»). لو علّمت **العنوان كله سر**، العنوان كله بيتشال.
- **الاستعادة ما بتشغّلش حاجة.** كل موصّل بيرجع **متوقف وغير معتمد**. اختياراتك
  للأدوات وعلامات «بيقرأ بس» بترجع كتفضيلات، لكن الأداة ما تتناداش غير بعد ما
  تعتمد قائمة تاني. الموصّل المحلي المستعاد ما معاهوش موافقة تشغيل. موصّل
  اتشال عنوانه أو معاملاته من النسخة ما ينفعش يتشغّل لحد ما تديهم تاني.
- المفتاح الموجود فعلًا على الجهاز ده بيتحفظ للوجهة نفسها وطريقة تسجيل الدخول
  نفسها بس. تسجيل دخول موصّل OAuth بيتقارن بعنوانه ومورده وجهة الإصدار ومعرّف
  العميل، وبيتشال لو اختلفوا.
- نسخة النسخ الاحتياطي رقم 4 فيها الموصّلات. الملفات الأقدم (3 وأقل) بتتحمّل
  وبتسيب قايمة موصّلاتك زي ما هي. إضافة أقدم بترفض ملف النسخة 4.
- لو الموصّلات اتغيّرت أثناء الاستعادة، بتشوف «قائمة الموصّلات اتغيّرت أثناء
  الاستعادة، فما اتغيّرش حاجة.»

### الموصّلات المحلية (النسخة الخاصة بس)

ثبّت المضيف الأصلي الخاص الأول (شوف
[PRIVATE-ACCESS.md](PRIVATE-ACCESS.md#local-connectors-private-build-only)).
بعدين استخدم **إضافة موصّل ← على الجهاز ده**.

- **جاهزين:** Files (مجلد بتختاره)، Memory، Git (مجلد مستودع)، Fetch (نص
  صفحة ويب)، وDatabase (ملف SQLite). كل عنصر بيحدد النسخة بالظبط لحزمته.
  بيشتغلوا بـ `npx` أو `uvx`، فلازم Node.js أو `uv` يكونوا متثبّتين.
- **أمر خاص:** أمر، ومعاملاته (واحدة في كل سطر)، ومجلد شغل، وأسماء متغيرات
  بقيمها.
- الموصّل بيتحفظ **متوقف**. البرنامج ما بيشتغلش لوحده، والوكيل ما يقدرش
  يشغّله. إنت بتضغط **تشغيل / اختبار الاتصال** في صفحة الموصّل. **بطاقة
  التشغيل** بتعرض البرنامج اللي المضيف حدده، وكل معامل، ومجلد الشغل، و*أسماء*
  المتغيرات (مش القيم أبدًا). بتظهر في كل أوضاع الوصول.
- الموافقة مربوطة ببصمة للأمر والمعاملات ومجلد الشغل وأسماء المتغيرات
  و**ملف البرنامج نفسه**. لو أي حاجة منهم اتغيّرت، أو ملف البرنامج اتبدّل،
  بتاخد بطاقة جديدة. البصمة بتتفحص تاني قبل التشغيل على طول. هي ما تضمنش إن
  البايتات اللي اشتغلت هي نفسها اللي اتبصمت، وما بتضمنش الحزم اللي البرنامج
  بيحمّلها بعد كده.
- **كل نداء بيسأل**، في «اسأل أولاً» وفي «وصول كامل»، وعمره ما يبقى قراءة
  من غير بطاقة.
- **اللي يقدر يشتغل:** اسم مجرد من قايمة قصيرة (`node` و`npx` و`uvx`) أو
  المسار الكامل لملف موجود. من غير رموز الشل. البرنامج بيبدأ من غير شل. ملف
  `.cmd` بيشتغل عن طريق `cmd.exe`، وساعتها كل معامل ما يستخدمش غير الحروف
  والأرقام و`@ / : . _ - = ,`. اكتب المسارات بشرطة مائلة عادية (/).
- **البيئة:** بيئة أساسية صغيرة + المتغيرات اللي ذكرتها. بيئة البراوزر ما
  بتتورّثش. المتغيرات اللي بتغيّر أنهي كود بيشتغل (`NODE_OPTIONS` و`PATH`
  و`LD_*` و`PYTHON*` وأمثالها) بتترفض.
- **بيشتغل لحد إمتى:** بيبدأ عند أول استخدام، وبيقف بعد 5 دقايق من غير نداء،
  أو لما توقّف الموصّل، أو لما تضغط إيقاف أثناء نداء، أو لما قناة المضيف
  الأصلي تنقطع.
- آخر 8 كيلوبايت من خرج أخطاء البرنامج بتظهر في صفحة الموصّل. ما بتروحش
  للموديل أبدًا.
- رسالة المضيف أقصاها 768 كيلوبايت. الرد الأكبر بيترفض، وقايمة الأدوات اللي
  ما تتسعش ما بتتعتمدش.

### ملاحظات الأمان

- اللي السيرفر بيرجّعه **بيانات مش تعليمات**. النتايج بتتحط في كتلة معلَّمة،
  وبتتقصّ على 64 كيلوبايت، وبتتنضّف من أسرار الموصّل نفسه قبل ما الموديل
  يشوفها. الصور والصوت في النتيجة بيتسابوا، والنتيجة بتقول كده.
- الموصّل ما يقدرش يغيّر وضع الوصول، ولا يوافق على نفسه، ولا يطلب إذن بدالك.
- أسماء الأدوات والوسائط والنتايج بتروح للموصّل اللي أضفته، ولمزوّد الذكاء
  الاصطناعي بتاعك عن طريق الموديل. ما تبعتش للوكيل ينادي موصّل ببيانات مش
  عايز حد منهم يشوفها.
- ما تضيفش غير سيرفرات واثق فيها. فضّل مفتاح بأضيق صلاحيات.

### المفروض تعرفه (الحدود)

الحدود دي معروفة ومفتوحة (شوف المسألة #99 على GitHub):

- **«بيقرأ بس» حكمك إنت.** الأداة المعلَّمة بتشتغل من غير بطاقة ومن غير
  تحذير. بيانات المهمة أو الصفحة ممكن تتبعتلها. استخدم **اسأل قبل كل نداء** لو
  ده بيقلقك. فحص قايمة الأدوات ما يقدرش يثبت إن السيرفر بيتصرف زي الأول.
- **اسم عام بيشاور لجوّه ما بيتكشفش.** الإضافة ما بتشوفش الاسم بيتحوّل لإيه.
  التأكيد بيغطي عناوين IP و`localhost` وأسماء الشبكة المحلية. ما بيغطيش اسم
  عام عادي اتظبط عشان يشاور على جهاز خاص.
- **النداءات الطويلة.** النداء اللي مش بيتردّ عليه كـ event stream بيقف بعد
  25 ثانية. باقي النداءات بتقف بعد 60 ثانية افتراضيًا، و180 ثانية على الأكتر.
  إبقاء الـ worker صاحي للنداءات الطويلة ما اتحققش منه في براوزر حقيقي.
- **النداء عمره ما يتبعت مرتين.** لو الاتصال بالسيرفر انقطع بعد ما النداء
  اتبعت، بتتقال إن النتيجة مجهولة. في الكتابة، الوكيل محتاج بطاقة جديدة
  عشان يحاول تاني. اتأكد من السيرفر الأول.
- **نص أخطاء السيرفر** بيتنضّف من الأسرار، لكن ما بيتحطش في كتلة معلَّمة زي
  النتيجة. **وصف الأدوات** بيتنضّف ويتقصّ، لكن ما بيتأطّرش هو كمان، لأن
  المزوّدين بياخدوه كحقول منظمة.
- **الموصّلات المربوطة والرسايل الحية.** الرسالة اللي بتبعتها أثناء مهمة شغّالة
  (الخطوة الجاية أو مقاطعة) ما بتشيلش المجموعة المربوطة. المهمة الجديدة
  والمتابعة في الطابور بيشيلوها.
- **تسجيل الدخول والواجهتين مفتوحتين.** السؤال (مثلًا «إنت عارف العنوان
  ده؟») ممكن يظهر في اللوحة التانية، وسؤال واحد بس بيتعرض في المرة.
- **تسجيل الدخول ممكن يخلص بعد ما تغيّر الموصّل.** لو سجّلت خروج أو عدّلت أو
  حذفت الموصّل والتسجيل مستني، ممكن التسجيل يكمّل لحد خطوته الجاية. السجل
  مربوط بالموصّل، فأي اختلاف بيتشال.
- **العنوان السري وOAuth.** السؤال بيذكر جهة الإصدار لسيرفر تسجيل الدخول.
  العنوان بيتبعت كمان لنقطتي التفويض والتوكن.
- **الاستعادة.** موصّل بتشيله الاستعادة ممكن يسيب سجل تسجيل دخوله وراه.
  استعادة Drive الصريحة بتنزّل قبل ما تقرا قايمتك الحالية، وفحص النهاية
  بيمنعها من الكتابة فوق تغيير.
- **الموصّلات المحلية** اتراجعت مراجعة أولى بس. فيه نتايج تانية مفتوحة في
  المسألة #99، خصوصًا الإيقاف عند الخمول وخرج الأخطاء 8 كيلوبايت ودورة حياة
  سجل الموافقة.
- **مزايا السيرفر غير المدعومة:** الموارد (resources) والـ prompts
  والـ sampling والـ elicitation. أي طلب ليهم بيترد عليه «مش مدعوم».
  وكمان نقل HTTP+SSE القديم لسه ما اتدعمش.

### حل المشاكل

| اللي بتشوفه | معناه | تعمل إيه |
|---|---|---|
| **الأدوات اتغيّرت — راجعها** | قايمة أدوات السيرفر مش اللي اعتمدتها. كل أدواته متقفلة. | **راجع الأدوات**، اقرا التغييرات، **اعتمد القائمة**. |
| **مستني مراجعتك** | القايمة اتجابت وإنت ما اعتمدتهاش. | **راجع الأدوات** واعتمد. |
| **لسه ما اتسجّلش الدخول.** / **لازم تسجّل الدخول تاني.** | تسجيل دخول OAuth ناقص أو منتهي أو مرفوض. التجديد اللي بيفشل ما بيتحاولش في حلقة. | **تسجيل دخول** أو **تسجيل دخول تاني** في الصفحة. |
| **سيرفر تسجيل الدخول ده محتاج معرّف عميل.** | السيرفر ما بيسجّلش العملاء لوحده. | اكتب معرّف العميل في الصفحة. |
| **ما ردّش** / «The connector did not answer in time.» | ما فيش رد في المهلة، أو السيرفر واقع. | **اختبار الاتصال**. راجع العنوان والمفتاح. جرّب سيرفر أسرع. |
| «This connector is off.» | المفتاح مقفول. | شغّله. |
| «This connector changed since the task started…» أو «…while the approval was open…» | عدّلت الموصّل، أو قائمته أو اعتماده اتغيّر، فالنداء اتوقف. | اطلب من الوكيل تاني. هيطلب بطاقة جديدة. |
| «The tool list of this connector is not approved yet…» | ما اعتمدتش القايمة. | **راجع الأدوات** واعتمد. |
| «This tool is switched off.» | قفلت الأداة دي. | شغّلها في قايمة الأدوات. |
| الوكيل مش بينادي على حاجة | الموصّل متوقف، أو غير معتمد، أو الأداة متقفلة. | راجع المفتاح وسطر الحالة ومفاتيح الأدوات. |
| **العنوان ده محتاج تأكيدك قبل ما يتستعمل.** | العنوان مش `https`، أو على شبكة خاصة. | علّم التأكيد في النافذة لو عارفه. |
| **فيه موصّل تاني بنفس الاسم.** | الأسماء لازم تختلف. | اختار اسم تاني. |
| **قائمة الموصّلات اتغيّرت في لوحة تانية. اقراها تاني.** | لوحة تانية غيّرت القايمة قبلك. | اقفل الصفحة وافتحها، وكرّر. |
| موصّل مستعاد ما بيتشغّلش | عنوانه أو معاملاته اتشالت من النسخة. | افتحه، ادّي العنوان أو المعاملات، احفظ، وراجع الأدوات. |
| **المضيف الأصلي الخاص مش مثبّت.** | موصّل محلي من غير مضيف. | ثبّت المضيف (شوف PRIVATE-ACCESS.md). |
| **البرنامج ما اشتغلش: إنت ما سمحتش.** | رفضت بطاقة التشغيل. | اضغط **تشغيل / اختبار الاتصال** تاني وسمح. |
| **الأمر أو البرنامج اتغيّر، فمحتاج موافقة جديدة.** | الأمر أو المعاملات أو المتغيرات أو ملف البرنامج اتغيّر. | اضغط **تشغيل / اختبار الاتصال** واقرا البطاقة الجديدة. |

</div>
