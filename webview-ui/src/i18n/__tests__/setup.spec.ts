import i18next, { LANGUAGE } from "../setup"

it("ships every English namespace and no other language", () => {
	for (const namespace of ["chat", "common", "history", "settings"]) {
		expect(i18next.hasResourceBundle(LANGUAGE, namespace)).toBe(true)
	}
	expect(Object.keys(i18next.store.data)).toEqual(["en"])
	// eslint-disable-next-line no-restricted-syntax -- checks loaded resources outside React; nothing is memoized
	expect(i18next.t("common:errorBoundary.title")).toBe("Something went wrong")
})

it.each([
	[1, "Delete 1 Item"],
	[2, "Delete 2 Items"],
])("renders the plural form for a count of %d", (count, expected) => {
	// eslint-disable-next-line no-restricted-syntax -- checks loaded resources outside React; nothing is memoized
	expect(i18next.t("history:deleteItems", { count })).toBe(expected)
})
