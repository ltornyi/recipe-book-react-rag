import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { validateCreateRecipe, validateUpdateRecipe } from "../shared/validate";
import { ok, created, noContent, badRequest, serverError } from "../shared/responseHelpers";
import { tryGetUser } from "../shared/auth";
import { generateEmbedding } from "../shared/openAI";
import { deleteRecipeFromSearchIndex, SearchRecipe, storeRecipeInSearchIndex } from "../shared/search";
import { importRecipeFromUrl, RecipeImportError } from "../shared/recipeImport";
import * as ords from "../shared/ords";

/**
 * Recipes API handlers
 */

export async function listRecipes(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
    try {
        const { user, error } = tryGetUser(request);
        if (error) return error;

        const q = request.query.get("q") || undefined;

        const accessToken = await ords.getAccessToken(context);
        const result = await ords.getRecipeList(accessToken, q, user);
        return ok(result);
    } catch (err: any) {
        context.error("Unhandled error in listRecipes", err);
        return serverError();
    }
}

export async function getRecipe(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
    try {
        const { user, error } = tryGetUser(request);
        if (error) return error;

        const id = parseInt(request.params.id, 10);
        if (isNaN(id)) return badRequest({ error: "Invalid id" });

        const accessToken = await ords.getAccessToken(context);
        const row = await ords.getRecipeById(accessToken, id, user);
        if (!row) return { status: 404, jsonBody: { error: "Not found" } };
        return ok(row);
    } catch (err: any) {
        context.error("Unhandled error in getRecipe", err);
        return serverError();
    }
}

export async function importRecipe(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
    try {
        const { error } = tryGetUser(request);
        if (error) return error;

        let body: { url?: unknown };
        try {
            body = await request.json() as { url?: unknown };
        } catch {
            return badRequest({ error: "Invalid JSON body" });
        }
        if (typeof body?.url !== "string" || body.url.trim().length === 0 || body.url.length > 2048) {
            return badRequest({ error: "A valid webpage URL is required." });
        }

        const recipe = await importRecipeFromUrl(body.url.trim());
        return ok(recipe ? { found: true, recipe } : { found: false });
    } catch (err) {
        if (err instanceof RecipeImportError) {
            if (err.status === 400) return badRequest({ error: err.message });
            return { status: err.status, jsonBody: { error: err.message } };
        }
        context.error("Unhandled error in importRecipe", err);
        return serverError();
    }
}

async function buildSearchRecipe(recipeId: number, title: string, ingredients: string, steps: string): Promise<SearchRecipe> {
    const embedding = await generateEmbedding(`${title}\n\n${ingredients}\n\n${steps}`);
    return {
        id: recipeId.toString(),
        title,
        ingredients,
        steps,
        embedding
    };
}

export async function createRecipe(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
    try {
        const { user, error } = tryGetUser(request);
        if (error) return error;
        
        let body: any;
        try {
            body = await request.json();
        } catch (parseErr) {
            return badRequest({ error: "Invalid JSON body" });
        }
        
        const v = validateCreateRecipe(body);
        if (v) return badRequest(v);

        const accessToken = await ords.getAccessToken(context);
        const newId = await ords.createRecipe(accessToken, body, user);

        try {
            const searchRecipe = await buildSearchRecipe(newId, body.title, body.ingredients, body.steps);
            await storeRecipeInSearchIndex(searchRecipe);
        } catch (searchErr) {
            context.error("Failed to store recipe in search index", searchErr);
            // const errorMessage =
            //     searchErr instanceof Error
            //         ? searchErr.stack ?? searchErr.message
            //         : String(searchErr);
            // return serverError(errorMessage + ', node version:' + process.version);
            return serverError("Failed to store recipe in search index: " + (searchErr as Error).message);
        }

        return created({ recipe_id: newId, message: "Created" });
    } catch (err: any) {
        context.error("Unhandled error in createRecipe", err);
        return serverError();
    }
}

export async function updateRecipe(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
    try {
        const { user, error } = tryGetUser(request);
        if (error) return error;
        const id = parseInt(request.params.id, 10);
        if (isNaN(id)) return badRequest({ error: "Invalid id" });

        let body: any;
        try {
            body = await request.json();
        } catch (parseErr) {
            return badRequest({ error: "Invalid JSON body" });
        }

        const v = validateUpdateRecipe(body);
        if (v) return badRequest(v);

        const accessToken = await ords.getAccessToken(context);
        const updated = await ords.updateRecipe(accessToken, id, body, user);
        if (!updated) return { status: 404, jsonBody: { error: "Not found or not permitted" } };

        try {
            const searchRecipe = await buildSearchRecipe(id, body.title, body.ingredients, body.steps);
            await storeRecipeInSearchIndex(searchRecipe);
        } catch (searchErr) {
            context.error("Failed to update recipe in search index", searchErr);
            return serverError("Failed to update recipe in search index: " + (searchErr as Error).message);
        }

        return ok({ recipe_id: id, message: "Updated" });
    } catch (err: any) {
        context.error("Unhandled error in updateRecipe", err);
        return serverError();
    }
}

export async function deleteRecipe(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
    try {
        const { user, error } = tryGetUser(request);
        if (error) return error;
        const id = parseInt(request.params.id, 10);
        if (isNaN(id)) return badRequest({ error: "Invalid id" });

        const accessToken = await ords.getAccessToken(context);
        const deleted = await ords.deleteRecipe(accessToken, id, user);
        if (!deleted) return { status: 404, jsonBody: { error: "Not found or not permitted" } };

        try {
            await deleteRecipeFromSearchIndex(id.toString());
        } catch (searchErr) {
            context.error("Failed to remove recipe from search index", searchErr);
            return serverError("Failed to remove recipe from search index: " + (searchErr as Error).message);
        }

        return noContent();
    } catch (err: any) {
        context.error("Unhandled error in deleteRecipe", err);
        return serverError();
    }
}

app.http('recipesList', {
    route: "recipes",
    methods: ['GET'],
    authLevel: 'anonymous',
    handler: listRecipes
});

app.http('recipesGet', {
    route: "recipes/{id}",
    methods: ['GET'],
    authLevel: 'anonymous',
    handler: getRecipe
});

app.http('recipesImport', {
    route: "recipes/import",
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: importRecipe
});

app.http('recipesCreate', {
    route: "recipes",
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: createRecipe
});

app.http('recipesUpdate', {
    route: "recipes/{id}",
    methods: ['PUT'],
    authLevel: 'anonymous',
    handler: updateRecipe
});

app.http('recipesDelete', {
    route: "recipes/{id}",
    methods: ['DELETE'],
    authLevel: 'anonymous',
    handler: deleteRecipe
});
