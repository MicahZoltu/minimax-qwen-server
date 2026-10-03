import { createHash, randomBytes, randomInt, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Store } from "./db.ts";
import type { Settings } from "./types.ts";

const scryptAsync = promisify(scrypt) as unknown as (
	password: string,
	salt: Buffer,
	keylen: number,
	options: { N: number; r: number; p: number },
) => Promise<Buffer>;

const WORDS = `
able about above accept account across act action active activity actual add address adult advance advice afford afraid after again against age agency agent agree ahead alarm album alert alien alive allow almost alone along already also alter always amazing among amount ancient anger angle angry animal ankle announce answer antenna any apart appear apple apply approach approve april area argue arm army around arrange arrest arrive arrow art article artist ask asleep aspect assert assign assist assume attack attend audio august aunt author auto autumn average avoid awake award aware away awful baby back bad bag bake balance ball band bank bar bare base basic basket bath battle beach bean bear beard beat beauty become bed beer before begin behind being belief believe bell belong below belt bench bend benefit beside best better between beyond bicycle big bike bill billion bind bird birth biscuit bit bite black blade blame blank blanket blind block blood blow blue board boat body boil bomb bone book boost boot border born borrow boss both bottle bottom bounce bowl box boy brain branch brand brave bread break breed brick bridge brief bright bring broad broken bronze brother brown brush bubble bucket budget build bulb bunch burn burst bus bush business busy butter button buy cabin cable cake call calm camera camp can canal cancel candle candy cannot canvas cap capital captain car card care career cargo carpet carry cart case cash cast castle cat catch cause cave ceiling cell center century certain chain chair chalk chance change chapter charge chart chase cheap check cheese chef cherry chest chicken chief child chill chin chip chocolate choice choose church circle citizen city claim class clean clear click client cliff climate climb clinic clock close cloth cloud club clue coach coal coast coat code coffee coin cold collar collect college color column combine come comfort comic common company compare complete complex concern concert conclude condition confirm connect consider contact contain control convert cook cool copper copy coral core corn correct cost cotton couch could council count country county couple courage course court cousin cover craft crash crazy cream create credit creek crew crime crisp critic cross crowd crown crucial cruel cruise crush cry crystal cube culture cup curious current curtain curve custom customer cut cycle daily damage dance danger dare dark data date daughter day dead deal dear death debate debt decade decide decision declare decline decorate deep deer defeat defend define degree delay deliver demand dentist deny depart depend deposit depth describe desert design desk detail detect develop device devote diagram dial diamond diary dice diet differ digital dinner direct dirt dirty disagree discover discuss disease dish dismiss display distance divide doctor document dog dollar domain double doubt down download draft drag dragon drama draw dream dress drill drink drive drop drug drum dry duck due dust duty each eager eagle early earn earth ease east easy eat echo economy edge edit educate effect effort egg eight either elbow elder elect electric elegant element elephant elevator else email emerge emotion employ empty enable enact end enemy energy engage engine enjoy enough enter entire entry equal equip era error escape especially essay essential establish estate estimate ethics evening event ever every evidence exact examine example exceed except exchange excite excuse exercise exhaust exist exit expand expect expense expert explain explore export expose express extend extra eye face fact factor fade fail fair faith fall false fame family famous fan fancy fantasy far farm fashion fast fat father fault favor fear feature federal fee feed feel female fence festival fetch fever few fiber fiction field fight figure file fill film final find fine finger finish fire firm first fish fist fit five fix flag flame flash flat flavor flee flesh flight float floor flow flower fluid fly focus fog fold folk follow food foot force forest forget fork form formal format fortune forward found four frame free freeze fresh friend frog from front frost fruit fuel full fun function fund funny fur furniture future gain galaxy gallery game gap garage garden garlic gas gate gather gauge gaze gear gender general gentle genius genre ghost giant gift girl give glad glance glass globe glory glove goal goat god gold golf good govern grab grace grade grain grand grant grape graph grasp grass grave gray great green greet grid grief grill grip grocery ground group grow guard guess guest guide guilt guitar gun gym habit hair half hall hammer hand handle hang happen happy harbor hard harm harsh harvest hat hate have hazard head health heart heat heavy hedge heel height hello helmet help herb here hero hidden high hill hint hip hire history hit hobby hold hole holiday hollow holy home honest honey honor hook hope horizon horn horse hospital host hotel hour house hover human humble humor hundred hunger hunt hurry hurt husband ice icon idea ideal identify idle image imagine impact imply import impose improve inch include income indeed index indicate indoor industry infant inform initial injury inner input inquiry insect inside insight insist inspect install instance instant instead insult intake intend interest into invest invite involve iron island issue item jacket jail january japan jar jaw jazz jealous jeans jelly jewel job join joint joke journal journey joy judge juice jump junior jury just justice keen keep kettle key kick kid kidney kind king kiss kitchen knee knife knight knit knock knot know lab label labor lace lack ladder lady lake lamp land lane language lap large laser last late laugh launch laundry law lawn lawyer lay layer lazy lead leaf league lean learn lease least leather leave lecture left leg legal legend lemon lend length lens less lesson let letter level liberty library license life lift light like limb lime limit line link lion liquid list listen liter little live lizard load loan lobby local lock logic lonely long loop loose lord lose loss lost lot loud love low loyal luck lumber lunar lunch lung luxury machine mad magic magnet mail main major make male mall manage mango manner many map marble march margin marine mark market marry marsh mask mass master match material math matter mature maximum maybe mayor meadow meal mean measure meat medal media medical medicine medium meet melody melon melt member memory mention menu mercy merge merit merry mesh message metal method middle might mild mile milk mill mind mine mineral minor mint minute mirror miss mistake mix mobile model modern modest modify moment money monkey month mood moon moral more morning most mother motion motor mountain mouse mouth move movie much mud muffin mug multiple muscle museum mushroom music must mutual myself mystery myth nail name narrow nation native natural nature navy near neat necessary neck need negative neighbor neither nerve nest net network neutral never new news next nice night noble noise noon normal north nose note nothing notice novel now nuclear number nurse nut obey object observe obtain obvious occur ocean october offer office often oil okay old olive omit once onion online only open opera operate opinion oppose option orange orbit orchard order ordinary organ origin other ought ounce out outdoor outer output outside oven over own owner oxygen pace pack page pain paint pair palace pale palm pan panel panic paper parade parent park part party pass past pasta patch path patient pattern pause pay peace peach peak peanut pear peasant pedal pen pencil penguin people pepper percent perfect perform perhaps period permit person pet phase phone photo phrase physical piano pick picture piece pig pigeon pile pill pillow pilot pin pine pink pipe pitch pity pizza place plain plan plane planet plant plastic plate play please plug plus pocket poem poet point polar pole police policy polish polite political poor pop popular porch port portion pose position positive possible post potato potential pound pour powder power practice praise pray predict prefer prepare present preserve press pretend pretty prevent price pride primary prime print prior prison private prize problem process produce profit program progress project promise promote prompt proof proper property propose protect proud prove provide public pudding pull pulse pump punch punish pupil puppy purchase pure purple purpose purse push put puzzle quality quantity quarter queen question quick quiet quilt quit quite quote rabbit race radar radio rail rain raise rally ranch range rank rapid rare rate rather reach react read ready real reason receive recent recipe record recover red reduce refer reflect reform refuse regard region register regret regular reject relax release relief remain remember remind remove rent repair repeat replace reply report request require rescue research reserve resident resist resource respond rest result retain retire return reveal review reward rhythm rice rich ride ridge rifle right rigid ring rise risk river road roast rob robot rock rocket role roll roof room root rope rose rotate rough round route royal rub rubber rude rug rule run rural rush rust sacred sad safe sail salad salary salmon salt sample sand sandwich satellite satisfy sauce save say scale scan scare scarf scatter scene scent schedule scheme school science scissors score scout scrap screen script scrub sea search season seat second secret section secure seed seek seem select self sell send senior sense sentence separate sequence series serious serve session settle seven several severe shade shadow shake shallow shame shape share shark sharp shave sheep sheet shelf shell shelter shift shine ship shirt shock shoe shoot shop shore short should shoulder shout show shower shrimp shrine shut shy sick side siege sight sign signal silent silk silly silver similar simple since sing single sink sir sister sit site six size skate sketch ski skill skin skip skirt skull sky slave sleep slice slide slight slim slip slow small smart smell smile smoke smooth snake snap snow soap social society sock soft soil solar soldier solid solution solve some son song soon sorry sort soul sound soup source south space spare spark speak special species specific speech speed spell spend sphere spice spider spike spill spin spirit split spoil spoon sport spot spray spread spring square squash squeeze stable stack stadium staff stage stair stake stamp stand star stare start state station statue status stay steady steak steal steam steel steep steer stem step stick stiff still stock stomach stone stop store storm story stove straight strain strand strange strap street strength stretch strike string strip stroke strong structure struggle student studio study stuff style subject submit subway succeed sudden suffer sugar suggest suit summer summit sun sunny sunset supply support suppose sure surf surface surprise surround survey survive suspect swallow swap swear sweat sweep sweet swift swim swing switch sword symbol system table tackle tail take tale talent talk tall tank tape target task taste tax teach team tear technical tell temple temporary ten tend tennis tension tent term terrible test text than thank theater theme then theory there these thick thin thing think third thirsty thirty this thorn those though thought thread threat three thrive throat throne through throw thumb thunder ticket tide tidy tie tiger tight tile till tilt time tiny tip tire title toast today toe together tomato tomorrow tone tongue tonight tool tooth topic torch total touch tough tour toward towel tower town toy trace track trade traffic trail train trait transfer trap travel tray treat tree trend trial tribe trick trigger trim trip trophy trouble truck true trust truth try tube tunnel turn turtle twelve twenty twice twin twist two type typical ugly umbrella unable uncle under understand union unique unit universe unknown unless until unusual update upgrade upper upset urban urge usage use useful usual utility vacuum valid valley value van variable variety various vast vault vehicle velvet vendor venture verb verify version very vessel veteran via victory video view village vintage violin virtual virtue visible vision visit visual vital voice volume vote voyage wage wagon waist wait wake walk wall wallet want war ward warm warn wash waste watch water wave wax way weak wealth weapon wear weather weave web wedding week weight weird welcome welfare well west wet whale what wheel when where while whip whisper white whole whom whose why wide wife wild will win wind window wine wing wink winter wire wisdom wise wish witness wolf woman wonder wood wool word work world worry worth wound wrap wrist write wrong yard yarn year yellow yes yesterday yet yield yoga you young your youth zebra zero zone zoo
`.split(/\s+/).filter((word) => word.length > 0);

const UNIQUE_WORDS = Array.from(new Set(WORDS));

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SESSION_BYTES = 32;
const MAX_CONCURRENT_VERIFICATIONS = 4;

let activeVerifications = 0;
const verificationWaiters: (() => void)[] = [];

async function acquireVerificationSlot(): Promise<void> {
	while (activeVerifications >= MAX_CONCURRENT_VERIFICATIONS) {
		await new Promise<void>((resolve) => verificationWaiters.push(resolve));
	}
	activeVerifications += 1;
}

function releaseVerificationSlot(): void {
	activeVerifications -= 1;
	const next = verificationWaiters.shift();
	if (next !== undefined) next();
}

function generatePassphrase(words = 5): string {
	const parts: string[] = [];
	for (let i = 0; i < words; i++) {
		const index = randomInt(UNIQUE_WORDS.length);
		parts.push(UNIQUE_WORDS[index] as string);
	}
	return parts.join("-");
}

function hashPassword(password: string): string {
	const salt = randomBytes(16);
	const derived = scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
	return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const parts = stored.split("$");
	if (parts.length !== 6 || parts[0] !== "scrypt") return false;
	const n = Number(parts[1]);
	const r = Number(parts[2]);
	const p = Number(parts[3]);
	const salt = Buffer.from(parts[4] as string, "hex");
	const expected = Buffer.from(parts[5] as string, "hex");
	if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || expected.length === 0) return false;
	let derived: Buffer;
	try {
		derived = await scryptAsync(password, salt, expected.length, { N: n, r, p });
	} catch {
		return false;
	}
	return derived.length === expected.length && timingSafeEqual(derived, expected);
}

function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export class Auth {
	private readonly store: Store;
	private readonly settings: Settings;
	private readonly hashPath: string;

	constructor(store: Store, settings: Settings, secretsDir: string) {
		this.store = store;
		this.settings = settings;
		this.hashPath = join(secretsDir, "password.hash");
	}

	static ensurePassword(secretsDir: string): { created: boolean; password?: string } {
		const hashPath = join(secretsDir, "password.hash");
		if (existsSync(hashPath)) return { created: false };
		mkdirSync(secretsDir, { recursive: true });
		const password = generatePassphrase(5);
		writeFileSync(hashPath, `${hashPassword(password)}\n`, { mode: 0o600 });
		chmodSync(hashPath, 0o600);
		return { created: true, password };
	}

	async login(password: string, clientKey: string): Promise<{ token: string } | { error: string }> {
		const now = Date.now();
		const attempts = this.store.getLoginAttempts(clientKey);
		if (attempts.lockedUntil !== null && Date.parse(attempts.lockedUntil) > now) return { error: "locked" };
		if (!existsSync(this.hashPath)) return { error: "no-password" };
		const stored = readFileSync(this.hashPath, "utf8").trim();
		await acquireVerificationSlot();
		let valid: boolean;
		try {
			valid = await verifyPassword(password, stored);
		} finally {
			releaseVerificationSlot();
		}
		if (!valid) {
			this.store.recordLoginFailure(clientKey, this.settings.security.maxLoginAttempts, this.settings.security.lockoutMinutes);
			return { error: "invalid" };
		}
		this.store.clearLoginFailures(clientKey);
		this.store.deleteExpiredSessions(new Date(now).toISOString());
		const token = randomBytes(SESSION_BYTES).toString("hex");
		const expiresAt = new Date(now + this.settings.web.sessionHours * 3_600_000).toISOString();
		this.store.createSession(hashToken(token), expiresAt);
		return { token };
	}

	async validate(token: string | undefined): Promise<boolean> {
		if (token === undefined || token.length === 0) return false;
		const hashed = hashToken(token);
		const session = this.store.getSession(hashed);
		if (session === null) return false;
		if (Date.parse(session.expiresAt) <= Date.now()) {
			this.store.deleteSession(hashed);
			return false;
		}
		return true;
	}

	expiry(token: string | undefined): string | null {
		if (token === undefined || token.length === 0) return null;
		const session = this.store.getSession(hashToken(token));
		return session === null ? null : session.expiresAt;
	}

	async logout(token: string): Promise<void> {
		this.store.deleteSession(hashToken(token));
	}
}

export const WORD_LIST_SIZE = UNIQUE_WORDS.length;
