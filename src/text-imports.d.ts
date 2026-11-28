// Bundled templates imported with `with { type: "text" }`.
declare module "*.md" {
	const text: string;
	export default text;
}
declare module "*.yaml" {
	const text: string;
	export default text;
}
declare module "*.rules" {
	const text: string;
	export default text;
}
declare module "turndown-plugin-gfm" {
	export const gfm: import("turndown").Plugin;
}
