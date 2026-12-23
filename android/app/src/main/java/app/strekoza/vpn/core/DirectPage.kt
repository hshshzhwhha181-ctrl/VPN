package app.strekoza.vpn.core

import org.json.JSONArray
import org.json.JSONObject
import java.text.Collator
import java.util.Locale

/** An application the user can start from the launcher. */
data class LaunchableApp(val id: String, val label: String)

/** What the page needs to show the white list, see `requestDirect()` in web/app/js/bridge.js. */
object DirectPage {
    private const val OFFERED = "services"

    /**
     * @param domains what of each service gets past the tunnel on this device, see [DirectPlan.domains]
     * @return `{ groups: [{ id, services: [{ name, domains }] }], apps: [{ id, label, group, selected }] }`
     */
    fun toJson(list: DirectList, choice: DirectChoice, domains: Map<String, List<String>>, installed: List<LaunchableApp>, ownPackage: String): JSONObject =
        JSONObject()
            .put("groups", JSONArray(DirectGroup.entries.map { groupJson(it, list, domains) }))
            .put("apps", appsJson(list, choice, installed, ownPackage))

    private fun groupJson(group: DirectGroup, list: DirectList, domains: Map<String, List<String>>): JSONObject {
        val services = list.services.filter { it.group == group }.mapNotNull { service ->
            val past = domains[service.id].orEmpty()
            // Nothing of it goes past the tunnel, so there is nothing to tell.
            if (past.isEmpty() && service.apps.isEmpty() && service.prefixes.isEmpty()) null
            else JSONObject().put("name", service.name).put("domains", JSONArray(past))
        }
        return JSONObject().put("id", group.wire).put("services", JSONArray(services))
    }

    /** The listed ones first, in the order of the list; then those that are only offered; the others by name. */
    private fun appsJson(list: DirectList, choice: DirectChoice, installed: List<LaunchableApp>, ownPackage: String): JSONArray {
        val rank = list.services.withIndex().associate { (index, service) -> service to index }
        val order = { app: LaunchableApp ->
            val service = list.serviceOf(app.id)
            when {
                service != null -> rank.getValue(service)
                app.id in list.offered -> rank.size + list.offered.indexOf(app.id)
                else -> Int.MAX_VALUE
            }
        }
        val collator = Collator.getInstance(Locale.forLanguageTag("ru"))
        val apps = installed
            .filter { it.id != ownPackage }
            .distinctBy { it.id }
            .sortedWith(compareBy(order).then { a, b -> collator.compare(a.label, b.label) }.thenBy { it.id })
        return JSONArray(
            apps.map {
                JSONObject()
                    .put("id", it.id)
                    .put("label", it.label)
                    .put("group", list.serviceOf(it.id)?.group?.wire ?: if (it.id in list.offered) OFFERED else JSONObject.NULL)
                    .put("selected", choice.takes(it.id, list))
            }
        )
    }
}
